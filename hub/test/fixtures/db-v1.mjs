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
  seen_by_sender  INTEGER NOT NULL DEFAULT 0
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

-- The gate, enforced by the database as well as by the code: a request can
-- only become 'answered' if a used, approved 'answer' approval by the
-- recipient exists for it, and the stored answer hashes to exactly what
-- that approval recorded.
CREATE TRIGGER IF NOT EXISTS requests_answer_gate BEFORE UPDATE OF state, answer ON requests
WHEN NEW.state = 'answered'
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

CREATE TRIGGER IF NOT EXISTS requests_answered_frozen BEFORE UPDATE ON requests
WHEN OLD.state = 'answered' AND (NEW.answer IS NOT OLD.answer OR NEW.state <> 'answered')
BEGIN SELECT RAISE(ABORT, 'answered requests are final'); END;

CREATE TRIGGER IF NOT EXISTS requests_no_insert_answered BEFORE INSERT ON requests
WHEN NEW.state <> 'pending' OR NEW.answer IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'new requests start pending'); END;
`;

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.function('hub_sha256', { deterministic: true }, (s) => (s == null ? null : sha256(s)));
  db.exec(SCHEMA);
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

export function memberByToken(db, token) {
  if (!token) return null;
  const row = db
    .prepare('SELECT handle, display_name FROM members WHERE token_hash = ? AND disabled = 0')
    .get(sha256(token));
  return row ?? null;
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
