// The admin page at /admin. Read-only: every member's status and
// live sessions, and the questions and answers going between members.
// Served only to a browser signed in as an admin (see sso.mjs handleAdmin).
// Everything shown was written by members or their agents, so all of it is
// escaped, and the page runs no script (its CSP allows none).
import { LIVE_SESSION_MS, now } from './db.mjs';

const MAX_MESSAGES = 200;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function ago(ts) {
  if (ts == null) return '';
  const s = Math.max(0, Math.round((now() - ts) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const when = (ts) => (ts == null ? '' : `<span title="${esc(new Date(ts).toISOString())}">${esc(ago(ts))}</span>`);

export function renderDashboard(db, { admin, expires }) {
  const t = now();
  const members = db
    .prepare(
      `SELECT m.handle, m.display_name, m.email, m.disabled, m.sso_sub IS NOT NULL AS sso_linked, s.availability, s.updated_at
       FROM members m LEFT JOIN statuses s ON s.member = m.handle ORDER BY m.disabled, m.handle`
    )
    .all();
  const sessions = db.prepare('SELECT * FROM session_statuses WHERE updated_at > ? ORDER BY member, changed_at DESC').all(t - LIVE_SESSION_MS);
  const live = new Map();
  for (const s of sessions) live.set(s.member, [...(live.get(s.member) ?? []), s]);
  const requests = db.prepare(`SELECT * FROM requests ORDER BY created_at DESC LIMIT ${MAX_MESSAGES}`).all();
  const open = requests.filter((r) => r.state === 'pending' || r.state === 'accepted').length;

  const memberRows = members
    .map((m) => {
      const n = live.get(m.handle)?.length ?? 0;
      const state = m.disabled ? 'disabled' : n ? `${esc(m.availability ?? 'available')} · ${n} live session${n === 1 ? '' : 's'}` : 'offline';
      return `<tr${m.disabled ? ' class="dim"' : ''}><td><b>${esc(m.handle)}</b><br><span class="dim">${esc(m.display_name)}</span></td><td>${esc(m.email ?? '')}${m.sso_linked ? ' <span class="tag">SSO</span>' : ''}</td><td>${state}</td></tr>`;
    })
    .join('');

  const sessionRows = sessions.length
    ? sessions
        .map(
          (s) => `<tr><td><b>${esc(s.member)}</b><br><span class="dim">${esc(s.host)}</span></td>
<td>${esc(s.repo)}${s.branch ? `<br><span class="dim">${esc(s.branch)}</span>` : ''}<br><span class="dim">${esc(s.folder)}</span></td>
<td><span class="tag ${s.state === 'working' ? 'on' : ''}">${esc(s.state)}</span></td>
<td>${esc(s.task)}${s.areas ? `<br><span class="dim">Areas: ${esc(s.areas)}</span>` : ''}${s.ask_me_about ? `<br><span class="dim">Ask about: ${esc(s.ask_me_about)}</span>` : ''}</td>
<td>${when(s.changed_at)}<br><span class="dim">seen ${when(s.updated_at)}</span></td></tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="dim">No live Claude Code sessions.</td></tr>';

  const messageRows = requests.length
    ? requests
        .map((r) => {
          const body = r.purged_at ? '<span class="dim">(text removed by retention)</span>' : `<div class="text">${esc(r.body)}</div>`;
          const reply =
            r.state === 'answered'
              ? r.purged_at
                ? ''
                : `<div class="reply"><b>Answer</b> ${when(r.answered_at)}<div class="text">${esc(r.answer)}</div></div>`
              : r.state === 'declined'
                ? `<div class="reply"><b>Declined</b> ${when(r.decided_at)}${r.decline_reason ? `: ${esc(r.decline_reason)}` : ''}</div>`
                : '';
          return `<tr><td>${when(r.created_at)}</td><td><b>${esc(r.sender)}</b> → <b>${esc(r.recipient)}</b></td><td><span class="tag st-${esc(r.state)}">${esc(r.state)}</span></td>
<td><b>${esc(r.topic)}</b>${body}${reply}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="4" class="dim">No questions yet.</td></tr>';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>Team hub admin</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:1.5rem auto;padding:0 1rem;max-width:80rem;color:#222}
h1{font-size:1.3rem;margin:0}h2{font-size:1.05rem;margin:1.6rem 0 .5rem}
header{display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap}
table{border-collapse:collapse;width:100%}td,th{border-top:1px solid #e3e3e3;padding:.45rem .5rem;vertical-align:top;text-align:left}
th{font-weight:600;color:#555;font-size:.85rem}.dim{color:#777}tr.dim td{color:#999}
.tag{display:inline-block;padding:0 .4rem;border-radius:4px;background:#eee;font-size:.8rem}.tag.on{background:#dff3e4}
.st-pending{background:#fff1cc}.st-accepted{background:#e2ecff}.st-answered{background:#dff3e4}.st-declined{background:#f6dede}
.text{white-space:pre-wrap;margin-top:.25rem}.reply{margin-top:.5rem;padding-left:.6rem;border-left:3px solid #ddd}
button{font:inherit;padding:.25rem .8rem}.note{color:#777;font-size:.85rem}
</style></head><body>
<header><div><h1>Team hub</h1><span class="note">Signed in as ${esc(admin)} until ${esc(new Date(expires).toISOString().slice(11, 16))} UTC · refreshes every 30 s · read-only</span></div>
<form method="post" action="/admin/logout"><button>Sign out</button></form></header>
<h2>Members (${members.length})</h2>
<table><tr><th>Member</th><th>Email</th><th>Now</th></tr>${memberRows}</table>
<h2>Live sessions (${sessions.length})</h2>
<table><tr><th>Who</th><th>Where</th><th>State</th><th>Working on</th><th>Changed</th></tr>${sessionRows}</table>
<h2>Messages (${requests.length}${requests.length === MAX_MESSAGES ? ', newest' : ''}; ${open} open)</h2>
<table><tr><th>When</th><th>Between</th><th>State</th><th>Question and reply</th></tr>${messageRows}</table>
<p class="note">Message text is kept for the hub's retention period, then removed; who, when and state stay. Everything here was written by members or their agents.</p>
</body></html>`;
}
