// Storage for the team hub: members, status board, request queue,
// approval records and an append-only, hash-chained audit log.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');
export const newId = (prefix) => `${prefix}_${randomBytes(12).toString('base64url')}`;
export const now = () => Date.now();

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  handle       TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  disabled     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS statuses (
  member       TEXT PRIMARY KEY REFERENCES members(handle),
  project      TEXT NOT NULL DEFAULT '',
  task         TEXT NOT NULL DEFAULT '',
  areas        TEXT NOT NULL DEFAULT '',
  ask_me_about TEXT NOT NULL DEFAULT '',
  availability TEXT NOT NULL DEFAULT 'available',
  updated_at   INTEGER NOT NULL
);

-- state: pending -> accepted -> answered
--        pending|accepted -> declined
--        pending|accepted -> expired
CREATE TABLE IF NOT EXISTS requests (
  id              TEXT PRIMARY KEY,
  sender          TEXT NOT NULL REFERENCES members(handle),
  recipient       TEXT NOT NULL REFERENCES members(handle),
  topic           TEXT NOT NULL,
  body            TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('pending','accepted','declined','answered','expired')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  decided_at      INTEGER,
  decline_reason  TEXT,
  answer          TEXT,
  answer_approval TEXT REFERENCES approvals(id),
  answered_at     INTEGER,
  seen_by_sender  INTEGER NOT NULL DEFAULT 0,
  purged_at       INTEGER,
  hidden_removed  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS requests_recipient ON requests(recipient, state);
CREATE INDEX IF NOT EXISTS requests_sender ON requests(sender, state);

-- One row per approval form the hub raised. The id is a one-time nonce:
-- it is bound to one request, one member, one kind and the sha256 of the
-- text shown in the form, and it can be used once before it expires.
CREATE TABLE IF NOT EXISTS approvals (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('review','answer','status')),
  request_id  TEXT,
  member      TEXT NOT NULL REFERENCES members(handle),
  shown_text  TEXT NOT NULL,
  shown_sha   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  outcome     TEXT,
  final_sha   TEXT,
  edited      INTEGER NOT NULL DEFAULT 0
);

-- Short-lived access tokens, swapped for a member's long-lived key at
-- POST /api/token. Only hashes are stored.
CREATE TABLE IF NOT EXISTS access_tokens (
  token_hash TEXT PRIMARY KEY,
  member     TEXT NOT NULL REFERENCES members(handle),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS access_tokens_member ON access_tokens(member);

-- Keys a member got by signing in with company SSO (hub-login).
-- They work like the admin-issued key (swap at /api/token) but expire.
CREATE TABLE IF NOT EXISTS sso_keys (
  key_hash   TEXT PRIMARY KEY,
  member     TEXT NOT NULL REFERENCES members(handle),
  label      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sso_keys_member ON sso_keys(member);

-- Project teams, for who-can-ask-whom (HUB_ASK_SCOPE=team).
CREATE TABLE IF NOT EXISTS team_members (
  team   TEXT NOT NULL,
  member TEXT NOT NULL REFERENCES members(handle),
  PRIMARY KEY (team, member)
);
CREATE INDEX IF NOT EXISTS team_members_member ON team_members(member);

-- What each running Claude Code session is working on, published
-- by the team-hub mod on its own and kept current (no approval: the hub's
-- outbound filter takes secrets and internal details out of every field).
-- A row is live while the session sends heartbeats; an ended or silent
-- session's row goes (see purge and LIVE_SESSION_MS).
CREATE TABLE IF NOT EXISTS session_statuses (
  member       TEXT NOT NULL REFERENCES members(handle),
  session      TEXT NOT NULL,
  host         TEXT NOT NULL DEFAULT '',
  repo         TEXT NOT NULL DEFAULT '',
  branch       TEXT NOT NULL DEFAULT '',
  folder       TEXT NOT NULL DEFAULT '',
  task         TEXT NOT NULL DEFAULT '',
  areas        TEXT NOT NULL DEFAULT '',
  ask_me_about TEXT NOT NULL DEFAULT '',
  state        TEXT NOT NULL DEFAULT 'idle',
  started_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  changed_at   INTEGER NOT NULL,
  content_sha  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (member, session)
);

CREATE TABLE IF NOT EXISTS audit (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  request_id TEXT,
  detail     TEXT NOT NULL,
  prev_hash  TEXT NOT NULL,
  hash       TEXT NOT NULL
);

-- The audit log is append-only.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

CREATE TRIGGER IF NOT EXISTS requests_no_insert_answered BEFORE INSERT ON requests
WHEN NEW.state <> 'pending' OR NEW.answer IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'new requests start pending'); END;
`;

// The gate, enforced by the database as well as by the code: a request can
// only become 'answered' if a used, approved 'answer' approval by the
// recipient exists for it, and the stored answer hashes to exactly what
// that approval recorded. After that the answer is final; the one change
// allowed is the retention purge, which empties it once and stamps purged_at.
// Dropped and made again on every open, so an older database gets these.
const TRIGGERS = `
DROP TRIGGER IF EXISTS requests_answer_gate;
CREATE TRIGGER requests_answer_gate BEFORE UPDATE OF state, answer ON requests
WHEN NEW.state = 'answered' AND OLD.state <> 'answered'
BEGIN
  SELECT RAISE(ABORT, 'answer without a matching human approval')
  WHERE NOT EXISTS (
    SELECT 1 FROM approvals a
    WHERE a.id = NEW.answer_approval
      AND a.kind = 'answer'
      AND a.request_id = NEW.id
      AND a.member = NEW.recipient
      AND a.outcome = 'approved'
      AND a.used_at IS NOT NULL
      AND NEW.answer IS NOT NULL
      AND a.final_sha = hub_sha256(NEW.answer)
  );
  SELECT RAISE(ABORT, 'request was not accepted by its recipient')
  WHERE OLD.state <> 'accepted';
END;

DROP TRIGGER IF EXISTS requests_answered_frozen;
CREATE TRIGGER requests_answered_frozen BEFORE UPDATE ON requests
WHEN OLD.state = 'answered' AND (
  NEW.state <> 'answered'
  OR NEW.answer_approval IS NOT OLD.answer_approval
  OR (NEW.answer IS NOT OLD.answer AND NOT (OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL AND NEW.answer IS NULL))
  OR (OLD.purged_at IS NOT NULL AND NEW.purged_at IS NOT OLD.purged_at)
)
BEGIN SELECT RAISE(ABORT, 'answered requests are final'); END;
`;

function migrate(db) {
  const cols = db.prepare(`SELECT name FROM pragma_table_info('requests')`).all().map((c) => c.name);
  if (!cols.includes('purged_at')) db.exec('ALTER TABLE requests ADD COLUMN purged_at INTEGER');
  if (!cols.includes('hidden_removed')) db.exec('ALTER TABLE requests ADD COLUMN hidden_removed INTEGER NOT NULL DEFAULT 0');
  // The Claude Code session that asked (its reply goes back there), and the
  // question this one consults about (a teammate gathering answers).
  if (!cols.includes('asker_session')) db.exec('ALTER TABLE requests ADD COLUMN asker_session TEXT');
  if (!cols.includes('for_request')) db.exec('ALTER TABLE requests ADD COLUMN for_request TEXT');
  // The company email an admin links to a member, and the SSO
  // subject bound on their first sign-in.
  const mcols = db.prepare(`SELECT name FROM pragma_table_info('members')`).all().map((c) => c.name);
  if (!mcols.includes('email')) db.exec('ALTER TABLE members ADD COLUMN email TEXT');
  if (!mcols.includes('sso_sub')) db.exec('ALTER TABLE members ADD COLUMN sso_sub TEXT');
  // Approval codes (src/totp.mjs): the secret and the last time step used,
  // so each code works once. Set only through an SSO sign-in in a browser
  // (or by an admin on the hub's own machine), never with a member's key.
  if (!mcols.includes('totp_secret')) db.exec('ALTER TABLE members ADD COLUMN totp_secret TEXT');
  if (!mcols.includes('totp_step')) db.exec('ALTER TABLE members ADD COLUMN totp_step INTEGER NOT NULL DEFAULT -1');
  // Wrong codes, kept across restarts: since the last right code (a hard
  // cap), and in the current 10-minute window (a short lock).
  if (!mcols.includes('totp_fails')) db.exec('ALTER TABLE members ADD COLUMN totp_fails INTEGER NOT NULL DEFAULT 0');
  if (!mcols.includes('totp_recent')) db.exec('ALTER TABLE members ADD COLUMN totp_recent INTEGER NOT NULL DEFAULT 0');
  if (!mcols.includes('totp_window')) db.exec('ALTER TABLE members ADD COLUMN totp_window INTEGER NOT NULL DEFAULT 0');
  // Offline alerts: when the member last called the hub, and their id in the
  // team chat (for an @mention).
  if (!mcols.includes('last_seen')) db.exec('ALTER TABLE members ADD COLUMN last_seen INTEGER');
  if (!mcols.includes('chat_id')) db.exec('ALTER TABLE members ADD COLUMN chat_id TEXT');
  if (!cols.includes('alerted_at')) db.exec('ALTER TABLE requests ADD COLUMN alerted_at INTEGER');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS members_email ON members(email) WHERE email IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS members_sso_sub ON members(sso_sub) WHERE sso_sub IS NOT NULL');
  db.exec(TRIGGERS);
}

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.function('hub_sha256', { deterministic: true }, (s) => (s == null ? null : sha256(s)));
  db.exec(SCHEMA);
  db.exec('BEGIN IMMEDIATE');
  try {
    migrate(db);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return db;
}

export function getSecret(db) {
  if (process.env.HUB_SECRET) return process.env.HUB_SECRET;
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'hmac_secret'`).get();
  if (row) return row.value;
  const value = randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO meta (key, value) VALUES ('hmac_secret', ?)`).run(value);
  return value;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function audit(db, actor, action, requestId, detail = {}) {
  const last = db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get();
  const prev = last ? last.hash : 'genesis';
  const ts = now();
  const d = JSON.stringify(detail);
  const hash = sha256([prev, ts, actor, action, requestId ?? '', d].join('\n'));
  db.prepare(
    'INSERT INTO audit (ts, actor, action, request_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(ts, actor, action, requestId ?? null, d, prev, hash);
  for (const fn of listeners.get(db) ?? []) {
    try {
      fn(action);
    } catch {}
  }
}

// Called after each audit row, so long-polls (/api/events) wake at once.
const listeners = new WeakMap();
export function onAudit(db, fn) {
  if (!listeners.has(db)) listeners.set(db, new Set());
  listeners.get(db).add(fn);
  return () => listeners.get(db)?.delete(fn);
}

export function auditHead(db) {
  return db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM audit').get().seq;
}

// Has anything happened for this member since the cursor? A new question to
// them, or a result on a question they sent. Says only that: no ids, names
// or text, so the wake signal is safe even if a model ever reads it.
export function changedSince(db, member, cursor) {
  const row = db
    .prepare(
      `SELECT 1 FROM audit a JOIN requests r ON r.id = a.request_id
        WHERE a.seq > ?
          AND ((a.action = 'request.asked' AND r.recipient = ?)
            OR (a.action IN ('request.answered', 'request.declined', 'request.expired') AND r.sender = ?))
        LIMIT 1`
    )
    .get(cursor, member, member);
  return !!row;
}

export function verifyAudit(db) {
  let prev = 'genesis';
  for (const r of db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
    const hash = sha256([prev, r.ts, r.actor, r.action, r.request_id ?? '', r.detail].join('\n'));
    if (r.prev_hash !== prev || r.hash !== hash) return { ok: false, badSeq: r.seq };
    prev = r.hash;
  }
  return { ok: true };
}

// Who a bearer token belongs to, and what kind it is: 'key' (a long-lived
// key: from the admin, keySource 'admin', or from an SSO sign-in, keySource
// 'sso') or 'access' (short-lived, from /api/token).
export function memberByToken(db, token) {
  if (!token) return null;
  const h = sha256(token);
  const key = db.prepare('SELECT handle, display_name FROM members WHERE token_hash = ? AND disabled = 0').get(h);
  if (key) return { ...key, tokenKind: 'key', keySource: 'admin' };
  const sso = db
    .prepare(
      `SELECT m.handle, m.display_name FROM sso_keys k JOIN members m ON m.handle = k.member
       WHERE k.key_hash = ? AND k.expires_at > ? AND m.disabled = 0`
    )
    .get(h, now());
  if (sso) return { ...sso, tokenKind: 'key', keySource: 'sso' };
  const access = db
    .prepare(
      `SELECT m.handle, m.display_name FROM access_tokens t JOIN members m ON m.handle = t.member
       WHERE t.token_hash = ? AND t.expires_at > ? AND m.disabled = 0`
    )
    .get(h, now());
  return access ? { ...access, tokenKind: 'access' } : null;
}

export function issueAccessToken(db, member, ttlMs) {
  const token = `thub_s_${randomBytes(24).toString('base64url')}`;
  const t = now();
  db.prepare('INSERT INTO access_tokens (token_hash, member, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), member, t, t + ttlMs);
  return { token, expiresAt: t + ttlMs };
}

export function revokeAccessTokens(db, member) {
  return db.prepare('DELETE FROM access_tokens WHERE member = ?').run(member).changes;
}

export function issueSsoKey(db, member, label, ttlMs) {
  const key = `thub_k_${randomBytes(24).toString('base64url')}`;
  const t = now();
  db.prepare('INSERT INTO sso_keys (key_hash, member, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(sha256(key), member, label, t, t + ttlMs);
  return { key, expiresAt: t + ttlMs };
}

export function revokeSsoKeys(db, member) {
  return db.prepare('DELETE FROM sso_keys WHERE member = ?').run(member).changes;
}

// Who-can-ask-whom. 'everyone': any active member. 'team': only members
// who share at least one project team with you.
export function canReach(db, from, to, scope = 'everyone') {
  if (scope !== 'team') return true;
  return !!db
    .prepare('SELECT 1 FROM team_members a JOIN team_members b ON a.team = b.team WHERE a.member = ? AND b.member = ? LIMIT 1')
    .get(from, to);
}

// A session that sent nothing for this long is not shown (the mod sends a
// heartbeat every few minutes), and its row goes at the next purge.
export const LIVE_SESSION_MS = 15 * 60_000;

export function endSessions(db, member) {
  return db.prepare('DELETE FROM session_statuses WHERE member = ?').run(member).changes;
}

// Retention: message text is kept for a short time, metadata (who, when,
// state, hashes) and the audit log for good. Closed requests older than
// bodyDays lose their body, answer and decline reason; approvals older than
// bodyDays lose the text they showed, unless their question is still open;
// statuses not updated for statusDays are removed; expired access tokens go.
export function purge(db, { bodyDays = 30, statusDays = 30 } = {}) {
  const t = now();
  const bodyCut = t - bodyDays * 86400_000;
  const statusCut = t - statusDays * 86400_000;
  return tx(db, () => {
    const requests = db
      .prepare(
        `UPDATE requests SET body = '', answer = NULL, decline_reason = NULL, purged_at = ?
         WHERE purged_at IS NULL AND state IN ('answered','declined','expired')
           AND COALESCE(answered_at, decided_at, created_at) < ?`
      )
      .run(t, bodyCut).changes;
    const approvals = db
      .prepare(
        `UPDATE approvals SET shown_text = ''
         WHERE shown_text <> '' AND created_at < ?
           AND (request_id IS NULL OR request_id NOT IN (SELECT id FROM requests WHERE state IN ('pending','accepted')))`
      )
      .run(bodyCut).changes;
    const statuses = db.prepare('DELETE FROM statuses WHERE updated_at < ?').run(statusCut).changes;
    db.prepare('DELETE FROM session_statuses WHERE updated_at < ?').run(t - LIVE_SESSION_MS);
    const tokens =
      db.prepare('DELETE FROM access_tokens WHERE expires_at <= ?').run(t).changes +
      db.prepare('DELETE FROM sso_keys WHERE expires_at <= ?').run(t).changes;
    if (requests + approvals + statuses > 0) audit(db, 'hub', 'retention.purged', null, { requests, approvals, statuses, bodyDays, statusDays });
    return { requests, approvals, statuses, tokens };
  });
}

export function expireStale(db) {
  const t = now();
  const stale = db
    .prepare(`SELECT id, sender, recipient FROM requests WHERE state IN ('pending','accepted') AND expires_at <= ?`)
    .all(t);
  for (const r of stale) {
    tx(db, () => {
      db.prepare(`UPDATE requests SET state = 'expired', decided_at = ? WHERE id = ? AND state IN ('pending','accepted')`).run(t, r.id);
      audit(db, 'hub', 'request.expired', r.id, { sender: r.sender, recipient: r.recipient });
    });
  }
}
