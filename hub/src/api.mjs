// REST API for the team-hub mod (the inbox pane). Same bearer token as /mcp,
// and every approval goes through gate.mjs, exactly as the MCP forms do:
// a start call mints a one-time approval for the text shown, a finish call
// spends it with the member's decision.
import { isGateError, makeGate, sessionSeen } from './gate.mjs';
import { audit, issueAccessToken } from './db.mjs';

const MAX_JSON = 64 * 1024;

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_JSON) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

const str = (v) => (typeof v === 'string' ? v : undefined);

export async function handleApi(req, url, { db, secret, member, config }) {
  const gate = makeGate({ db, secret, member, config });
  const path = url.pathname.replace(/^\/api/, '');
  // The plugin names its Claude Code session on every call: a reply goes
  // back to the session that asked while that session is running.
  sessionSeen(member.handle, req.headers['x-team-hub-session']);
  const m = /^\/requests\/(req_[A-Za-z0-9_-]{1,40})\/(review|answer)\/(start|finish)$/.exec(path);
  try {
    if (req.method === 'GET' && path === '/inbox') return [200, gate.inbox()];
    if (req.method === 'GET' && path === '/mine') return [200, gate.mine()];
    // Teammates' live sessions, and the result of one question.
    if (req.method === 'GET' && path === '/teammates') return [200, { teammates: gate.teammates({ topic: url.searchParams.get('topic') ?? '' }) }];
    const res5 = /^\/requests\/(req_[A-Za-z0-9_-]{1,40})\/result$/.exec(path);
    if (req.method === 'GET' && res5) return [200, gate.readResult(res5[1])];
    if (req.method === 'POST' && path === '/token') {
      const issued = issueAccessToken(db, member.handle, config.accessTtlMs);
      audit(db, member.handle, 'token.issued', null, { expiresAt: issued.expiresAt });
      return [200, issued];
    }
    if (req.method !== 'POST') return [405, { error: 'method not allowed' }];
    const body = await readJson(req);

    if (path === '/presence') return [200, gate.setPresence(str(body.availability))];
    if (path === '/sessions/status') return [200, gate.publishSession(body)];
    if (path === '/sessions/end') return [200, gate.endSession(str(body.session))];
    if (path === '/status/start') return [200, gate.startStatus(body)];
    if (path === '/status/finish') {
      const edits = body.edits && typeof body.edits === 'object' ? body.edits : {};
      return [200, gate.finishStatus(str(body.state), { decision: str(body.decision), edits, blankKeeps: false })];
    }
    if (m) {
      const [, id, kind, step] = m;
      if (kind === 'review' && step === 'start') {
        const { state, request: r, flags, needsCode } = gate.startReview(id);
        return [200, { state, from: r.sender, subject: r.topic, body: r.body, createdAt: r.created_at, flags, needsCode }];
      }
      if (kind === 'review') {
        const res = gate.finishReview(id, str(body.state), { decision: str(body.decision), reason: str(body.reason), code: str(body.code) });
        return [200, { outcome: res.outcome, reason: res.reason ?? null, codeFailures: res.codeFailures ?? 0 }];
      }
      if (step === 'start') {
        const parked = gate.parkedDrafts().find((p) => p.request_id === id);
        const { state, draft, flags, needsCode } = gate.startAnswer(id, str(body.draft) ?? parked?.draft);
        return [200, { state, draft, flags, needsCode }];
      }
      const res = gate.finishAnswer(id, str(body.state), {
        decision: str(body.decision),
        replacement: str(body.replacement),
        reason: str(body.reason),
        note: str(body.note),
        code: str(body.code),
      });
      return [200, { outcome: res.outcome, text: res.text ?? null, edited: res.edited ?? false, codeFailures: res.codeFailures ?? 0 }];
    }
    return [404, { error: 'not found' }];
  } catch (e) {
    if (isGateError(e)) return [409, { error: e.message, ...(e.reason ? { reason: e.reason } : {}) }];
    if (e.status) return [e.status, { error: e.message }];
    throw e;
  }
}
