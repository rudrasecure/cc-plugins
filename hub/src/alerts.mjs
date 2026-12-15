// Offline alerts: when a question waits for a member who has no Claude Code
// session talking to the hub, post a short note to the team chat that
// @mentions them. The note names the sender only: never the subject or the
// question, which stay on the hub.
//
//   HUB_ALERT_WEBHOOK          the chat's incoming webhook URL (a secret; off when empty)
//   HUB_ALERT_KIND             discord | slack | generic (default generic: {"text": ...})
//   HUB_ALERT_DELAY_SECONDS    wait this long after the question (default 60)
//   HUB_ALERT_OFFLINE_MINUTES  offline = no hub call for this long (default 5)
import { audit, now } from './db.mjs';

const TIMEOUT_MS = 8000;
const PER_MEMBER_MS = 10 * 60_000; // at most one alert per member per 10 minutes
const MAX_AGE_MS = 6 * 3600_000; // older questions are not alerted

// Who called the hub lately: written at most once a minute per member.
export function makeSeen(db) {
  const touched = new Map(); // handle -> ms
  return (handle) => {
    const t = now();
    if (t - (touched.get(handle) ?? 0) < 60_000) return;
    touched.set(handle, t);
    db.prepare('UPDATE members SET last_seen = ? WHERE handle = ?').run(t, handle);
  };
}

export function alertBody(kind, { chatId, name, from, count }) {
  const others = count > 1 ? ` and ${count - 1} more question${count > 2 ? 's' : ''}` : '';
  const what = `${from} sent you a question on the team hub${others}. Open Claude Code and run /hub to see it.`;
  if (kind === 'discord') {
    return chatId && /^\d{5,25}$/.test(chatId)
      ? { content: `<@${chatId}> ${what}`, allowed_mentions: { users: [chatId] } }
      : { content: `${name}: ${what}`, allowed_mentions: { parse: [] } };
  }
  if (kind === 'slack') return { text: chatId && /^[UW][A-Z0-9]{2,20}$/.test(chatId) ? `<@${chatId}> ${what}` : `${name}: ${what}` };
  return { text: `${name}: ${what}`, member: name, chat_id: chatId ?? null, from };
}

export function makeAlerts({ db, config, fetchImpl = fetch }) {
  const url = String(config.alertWebhook ?? '');
  if (!url) return { sweep: async () => 0, close() {} };
  const kind = ['discord', 'slack'].includes(config.alertKind) ? config.alertKind : 'generic';
  const delay = (config.alertDelaySeconds ?? 60) * 1000;
  const offline = (config.alertOfflineMinutes ?? 5) * 60_000;
  const lastSent = new Map(); // member -> ms
  let running = false;

  async function post(body) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal, redirect: 'error' });
      return r.ok ? null : `HTTP ${r.status}`;
    } catch (e) {
      return e?.name === 'AbortError' ? 'timeout' : 'network error';
    } finally {
      clearTimeout(timer);
    }
  }

  // Questions that waited `delay` and are still pending, for members who
  // are offline now. A question is marked once its alert is sent; until then
  // it is looked at again on each sweep (its member may leave later).
  async function sweep() {
    if (running) return 0;
    running = true;
    let sent = 0;
    try {
      const t = now();
      const rows = db
        .prepare(
          `SELECT r.id, r.sender, r.recipient, m.display_name, m.chat_id, m.last_seen
           FROM requests r JOIN members m ON m.handle = r.recipient
           WHERE r.state = 'pending' AND r.alerted_at IS NULL AND r.created_at <= ? AND r.created_at > ? AND m.disabled = 0
           ORDER BY r.created_at`
        )
        .all(t - delay, t - MAX_AGE_MS);
      const byMember = new Map();
      for (const r of rows) {
        if ((r.last_seen ?? 0) > t - offline) continue; // online: they will see it in Claude Code
        const list = byMember.get(r.recipient) ?? [];
        list.push(r);
        byMember.set(r.recipient, list);
      }
      for (const [member, list] of byMember) {
        if (t - (lastSent.get(member) ?? 0) < PER_MEMBER_MS) continue;
        lastSent.set(member, t);
        const first = list[0];
        const err = await post(alertBody(kind, { chatId: first.chat_id, name: first.display_name || member, from: first.sender, count: list.length }));
        audit(db, 'hub', err ? 'alert.failed' : 'alert.sent', first.id, { to: member, count: list.length, kind, ...(err ? { error: err } : {}) });
        if (!err) {
          sent += 1;
          for (const r of list) db.prepare('UPDATE requests SET alerted_at = ? WHERE id = ? AND alerted_at IS NULL').run(t, r.id);
        }
      }
    } catch (e) {
      console.error('[team-hub] offline alert sweep failed:', e?.message ?? e);
    } finally {
      running = false;
    }
    return sent;
  }

  const timer = setInterval(() => void sweep(), 30_000);
  timer.unref();
  return { sweep, close: () => clearInterval(timer) };
}
