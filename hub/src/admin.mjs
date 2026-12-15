#!/usr/bin/env node
// Admin CLI for the team hub.
//   node src/admin.mjs add <handle> "<Display Name>" [email]   create a member, print token once
//   node src/admin.mjs email <handle> <email>           link a company email for SSO sign-in
//   node src/admin.mjs team <team> add|remove <handle>...   project teams (HUB_ASK_SCOPE=team)
//   node src/admin.mjs teams                            list teams and members
//   node src/admin.mjs keys [handle]                    list SSO-issued keys (no secrets)
//   node src/admin.mjs revoke-keys <handle>             end all SSO keys and access tokens
//   node src/admin.mjs rotate <handle>                  new token, old one stops working
//   node src/admin.mjs disable <handle>
//   node src/admin.mjs list
//   node src/admin.mjs audit [--limit N] [--member H]  show the audit log
//   node src/admin.mjs verify-audit                     check the hash chain
//   node src/admin.mjs purge [bodyDays] [statusDays]    run retention now (default 30 30)
//   node src/admin.mjs export <handle>                  everything stored about a member, as JSON
//   node src/admin.mjs code-reset <handle>              remove a member's approval code (lost phone)
//   node src/admin.mjs code-set <handle>                new approval code key, printed once (members without SSO)
//   node src/admin.mjs chat <handle> <id>|-             the member's chat user id for offline alerts (- clears)
import { randomBytes } from 'node:crypto';
import { groupSecret, newSecret, otpauthUri } from './totp.mjs';
import { audit, endSessions, openDb, purge, revokeAccessTokens, revokeSsoKeys, sha256, now, verifyAudit } from './db.mjs';
import { makeGate } from './gate.mjs';

const db = openDb(process.env.HUB_DB ?? './team-hub.db');
const [cmd, ...args] = process.argv.slice(2);
const newToken = () => `thub_${randomBytes(24).toString('base64url')}`;
const HANDLE = /^[a-z][a-z0-9_-]{1,31}$/;
const TEAM = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const member = (h) => {
  if (!db.prepare('SELECT 1 FROM members WHERE handle = ?').get(h ?? '')) throw new Error(`no such member: ${h}`);
  return h;
};

switch (cmd) {
  case 'add': {
    const [handle, name, email] = args;
    if (!HANDLE.test(handle ?? '')) throw new Error('handle: lowercase letters, digits, - or _, 2-32 chars');
    if (email && !EMAIL.test(email)) throw new Error('email: not an email address');
    const token = newToken();
    db.prepare('INSERT INTO members (handle, display_name, token_hash, created_at, email) VALUES (?, ?, ?, ?, ?)').run(
      handle,
      name || handle,
      sha256(token),
      now(),
      email ? email.toLowerCase() : null
    );
    audit(db, 'admin', 'member.added', null, { handle });
    console.log(`Added ${handle}. Token (shown once, give it to them privately):\n${token}`);
    break;
  }
  case 'rotate': {
    const token = newToken();
    const r = db.prepare('UPDATE members SET token_hash = ? WHERE handle = ?').run(sha256(token), args[0]);
    if (r.changes !== 1) throw new Error('no such member');
    revokeAccessTokens(db, args[0]);
    revokeSsoKeys(db, args[0]);
    audit(db, 'admin', 'member.token_rotated', null, { handle: args[0] });
    console.log(`New token for ${args[0]} (shown once):\n${token}`);
    break;
  }
  case 'disable': {
    const r = db.prepare('UPDATE members SET disabled = 1 WHERE handle = ?').run(args[0]);
    if (r.changes !== 1) throw new Error('no such member');
    revokeAccessTokens(db, args[0]);
    revokeSsoKeys(db, args[0]);
    endSessions(db, args[0]);
    audit(db, 'admin', 'member.disabled', null, { handle: args[0] });
    console.log(`Disabled ${args[0]}.`);
    break;
  }
  case 'list':
    console.table(
      db
        .prepare(
          `SELECT handle, display_name, email, sso_sub IS NOT NULL AS sso_linked, totp_secret IS NOT NULL AS approval_code, chat_id, disabled, datetime(created_at/1000, 'unixepoch') AS created,
                  (SELECT group_concat(team, ',') FROM team_members t WHERE t.member = m.handle) AS teams
           FROM members m`
        )
        .all()
    );
    break;
  case 'email': {
    const [h, email] = args;
    member(h);
    if (!EMAIL.test(email ?? '')) throw new Error('email: not an email address');
    // A new email unbinds the old SSO account: the next sign-in binds again.
    db.prepare('UPDATE members SET email = ?, sso_sub = NULL WHERE handle = ?').run(email.toLowerCase(), h);
    // Keys from the old account's sign-ins end too.
    revokeSsoKeys(db, h);
    revokeAccessTokens(db, h);
    audit(db, 'admin', 'member.email_set', null, { handle: h, email_sha: sha256(email.toLowerCase()) });
    console.log(`${h} signs in as ${email.toLowerCase()}.`);
    break;
  }
  case 'team': {
    const [team, op, ...handles] = args;
    if (!TEAM.test(team ?? '')) throw new Error('team: lowercase letters, digits, . - or _, up to 40 chars');
    if (!['add', 'remove'].includes(op) || !handles.length) throw new Error('usage: team <team> add|remove <handle>...');
    for (const h of handles) member(h);
    for (const h of handles) {
      const r =
        op === 'add'
          ? db.prepare('INSERT OR IGNORE INTO team_members (team, member) VALUES (?, ?)').run(team, h)
          : db.prepare('DELETE FROM team_members WHERE team = ? AND member = ?').run(team, h);
      if (r.changes) audit(db, 'admin', op === 'add' ? 'team.member_added' : 'team.member_removed', null, { team, handle: h });
    }
    console.log(`${team}: ${db.prepare('SELECT group_concat(member, \', \') AS m FROM team_members WHERE team = ?').get(team).m ?? '(empty)'}`);
    break;
  }
  case 'teams':
    console.table(db.prepare(`SELECT team, group_concat(member, ', ') AS members FROM team_members GROUP BY team ORDER BY team`).all());
    break;
  case 'keys':
    console.table(
      db
        .prepare(
          `SELECT member, label, datetime(created_at/1000, 'unixepoch') AS created, datetime(expires_at/1000, 'unixepoch') AS expires
           FROM sso_keys WHERE (? IS NULL OR member = ?) ORDER BY member, created_at`
        )
        .all(args[0] ?? null, args[0] ?? null)
    );
    break;
  case 'revoke-keys': {
    const h = member(args[0]);
    const n = revokeSsoKeys(db, h);
    revokeAccessTokens(db, h);
    audit(db, 'admin', 'member.sso_keys_revoked', null, { handle: h, count: n });
    console.log(`Ended ${n} SSO key(s) and all access tokens of ${h}.`);
    break;
  }
  case 'audit': {
    const limit = Number(args[args.indexOf('--limit') + 1]) || 50;
    const m = args.includes('--member') ? args[args.indexOf('--member') + 1] : null;
    const rows = db
      .prepare(
        `SELECT seq, datetime(ts/1000, 'unixepoch') AS at, actor, action, request_id, detail FROM audit
         WHERE (? IS NULL OR actor = ? OR detail LIKE ?) ORDER BY seq DESC LIMIT ?`
      )
      .all(m, m, m ? `%"${m}"%` : null, limit);
    for (const r of rows.reverse()) console.log(`${r.seq}\t${r.at}\t${r.actor}\t${r.action}\t${r.request_id ?? ''}\t${r.detail}`);
    break;
  }
  case 'verify-audit': {
    const v = verifyAudit(db);
    console.log(v.ok ? 'Audit chain OK.' : `Audit chain BROKEN at seq ${v.badSeq}.`);
    process.exitCode = v.ok ? 0 : 1;
    break;
  }
  case 'purge': {
    const [bodyDays = 30, statusDays = 30] = args.map(Number);
    console.log(purge(db, { bodyDays, statusDays }));
    break;
  }
  case 'export': {
    const m = db.prepare('SELECT handle FROM members WHERE handle = ?').get(args[0] ?? '');
    if (!m) throw new Error('no such member');
    console.log(JSON.stringify(makeGate({ db, secret: 'unused', member: m, config: {} }).mine(), null, 2));
    break;
  }
  case 'code-reset': {
    const h = member(args[0]);
    db.prepare('UPDATE members SET totp_secret = NULL, totp_step = -1, totp_fails = 0, totp_recent = 0 WHERE handle = ?').run(h);
    audit(db, 'admin', 'approval_code.reset', null, { handle: h });
    console.log(`Removed ${h}'s approval code. They set a new one at <hub>/auth/code (with HUB_REQUIRE_APPROVAL_CODE=1 they cannot send until then).`);
    break;
  }
  case 'code-set': {
    const h = member(args[0]);
    const secret = newSecret();
    db.prepare('UPDATE members SET totp_secret = ?, totp_step = -1, totp_fails = 0, totp_recent = 0 WHERE handle = ?').run(secret, h);
    audit(db, 'admin', 'approval_code.set', null, { handle: h, via: 'admin' });
    console.log(`Approval code key for ${h} (shown once; give it to them privately, for their authenticator app as a time-based setup key):\n${groupSecret(secret)}\n${otpauthUri(secret, h)}`);
    break;
  }
  case 'chat': {
    const [h, id] = args;
    member(h);
    if (!id || !(id === '-' || /^[A-Za-z0-9@._:-]{1,64}$/.test(id))) throw new Error('usage: chat <handle> <id>|-   (the id: letters, digits and @ . _ : -)');
    db.prepare('UPDATE members SET chat_id = ? WHERE handle = ?').run(id === '-' ? null : id, h);
    audit(db, 'admin', 'member.chat_set', null, { handle: h, set: id !== '-' });
    console.log(id === '-' ? `${h}: no chat id.` : `${h}: chat id ${id}.`);
    break;
  }
  default:
    console.log('usage: admin.mjs add|email|rotate|disable|list|team|teams|keys|revoke-keys|audit|verify-audit|purge|export|code-reset|code-set|chat');
    process.exitCode = 2;
}
