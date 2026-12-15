// SSO sign-in (device flow brokered by the hub, against a fake
// OpenID Connect provider) and who-can-ask-whom scopes.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openDb, sha256, now } from '../src/db.mjs';
import { startHub, loadConfig } from '../src/server.mjs';
import { verifyIdToken } from '../src/sso.mjs';

import { tmp, b64u, signJwt, fakeIdp, hubWith, browser, post, continueLink, field, signInBrowser } from './helpers.mjs';


describe('SSO sign-in', () => {
  let idp;
  let h;
  before(async () => {
    idp = await fakeIdp();
    h = await hubWith(idp);
  });
  after(async () => {
    await h.close();
    await idp.close();
  });

  test('a member signs in, confirms in the browser, and the terminal gets a working key', async () => {
    const start = await post(`${h.hub.url}/auth/device/start`, { label: 'alice-laptop' });
    assert.equal(start.status, 200);
    assert.match(start.body.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
    assert.equal(start.body.verification_uri, `${h.config.publicUrl}/auth/device`);
    const pending = await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code });
    assert.equal(pending.body.error, 'authorization_pending');

    const { b, confirm } = await signInBrowser(h, start.body.user_code);
    assert.equal(confirm.status, 200, confirm.text);
    assert.match(confirm.text, /You are <b>alice<\/b>/);
    assert.match(confirm.text, /alice-laptop/);
    assert.match(confirm.text, new RegExp(start.body.user_code));
    // Nothing is given before the extra click.
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'authorization_pending');

    const ok = await b(`${h.hub.url}/auth/approve`, { form: { id: field(confirm.text, 'id'), csrf: field(confirm.text, 'csrf'), decision: 'approve' } });
    assert.equal(ok.status, 200, ok.text);
    await new Promise((r) => setTimeout(r, 1100));
    const got = await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.match(got.body.key, /^thub_k_/);
    assert.equal(got.body.member, 'alice');
    assert.ok(got.body.expiresAt > Date.now() + 29 * 86400_000);

    // The key works like an admin key: the API, and a swap for an access token.
    assert.equal((await h.api(got.body.key, 'GET', '/inbox')).body.member, 'alice');
    const acc = await h.api(got.body.key, 'POST', '/token');
    assert.equal(acc.status, 200);
    assert.equal((await h.api(acc.body.token, 'GET', '/inbox')).status, 200);
    // Only once: the device code is spent.
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'expired_token');
    // Stored: a hash, the sso subject bound; audit has no key.
    assert.equal(h.db.prepare('SELECT sso_sub FROM members WHERE handle = ?').get('alice').sso_sub, 'sub-alice');
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM sso_keys WHERE key_hash = ?').get(sha256(got.body.key)).n, 1);
    const audit = h.db.prepare(`SELECT action, detail FROM audit WHERE action LIKE 'sso.%'`).all();
    assert.deepEqual(audit.map((a) => a.action), ['sso.linked', 'sso.signed_in', 'sso.key_issued']);
    assert.ok(!JSON.stringify(audit).includes(got.body.key));
    // The member can see it.
    const mine = (await h.api('alice', 'GET', '/mine')).body;
    assert.equal(mine.ssoKeys.length, 1);
    assert.equal(mine.member.email, 'alice@example.test');
  });

  test('Cancel in the browser denies the device', async () => {
    const start = await post(`${h.hub.url}/auth/device/start`, { label: 'x' });
    const { b, confirm } = await signInBrowser(h, start.body.user_code);
    await b(`${h.hub.url}/auth/approve`, { form: { id: field(confirm.text, 'id'), csrf: field(confirm.text, 'csrf'), decision: 'deny' } });
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'access_denied');
  });

  test('the confirm step needs the same browser, the same origin and the form token', async () => {
    const start = await post(`${h.hub.url}/auth/device/start`, { label: 'y' });
    const { confirm } = await signInBrowser(h, start.body.user_code);
    const form = { id: field(confirm.text, 'id'), csrf: field(confirm.text, 'csrf'), decision: 'approve' };
    // Another browser (no cookie), a cross-site post, a wrong token.
    assert.equal((await browser(h.config.publicUrl)(`${h.hub.url}/auth/approve`, { form })).status, 400);
    const { b: b2, confirm: c2 } = await signInBrowser(h, (await post(`${h.hub.url}/auth/device/start`, {})).body.user_code);
    assert.equal((await b2(`${h.hub.url}/auth/approve`, { form: { id: field(c2.text, 'id'), csrf: field(c2.text, 'csrf') }, origin: 'https://evil.test' })).status, 403);
    assert.equal((await b2(`${h.hub.url}/auth/approve`, { form: { id: field(c2.text, 'id'), csrf: 'wrong', decision: 'approve' } })).status, 400);
    // The code form also refuses a cross-site post.
    const b3 = browser('https://evil.test');
    assert.equal((await b3(`${h.hub.url}/auth/device/verify`, { form: { user_code: start.body.user_code } })).status, 403);
  });

  test('a callback in a browser that did not enter the code is refused', async () => {
    const start = await post(`${h.hub.url}/auth/device/start`, {});
    const b = browser(h.config.publicUrl);
    const v = await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: start.body.user_code } });
    const atIdp = await b(continueLink(v.text));
    const other = await browser(h.config.publicUrl)(atIdp.location);
    assert.equal(other.status, 400);
    assert.match(other.text, /not started in this browser/);
  });

  test('refused: no linked member, unverified email, other domain, disabled member, bad token', async () => {
    const tryAs = async (who, cfgHub = h, tamper = null) => {
      idp.who = who;
      idp.tamper = tamper;
      const start = await post(`${cfgHub.hub.url}/auth/device/start`, {});
      const { confirm } = await signInBrowser(cfgHub, start.body.user_code);
      idp.tamper = null;
      return confirm;
    };
    assert.match((await tryAs({ sub: 's-z', email: 'zed@example.test', email_verified: true })).text, /No team hub member is linked/);
    assert.match((await tryAs({ sub: 's-b', email: 'bob@example.test', email_verified: false })).text, /not verified/);
    // Alice is bound to sub-alice now: another account with her email is refused.
    assert.match((await tryAs({ sub: 'sub-mallory', email: 'alice@example.test', email_verified: true })).text, /linked to a different sign-in/);
    const { privateKey: other } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = await tryAs({ sub: 'sub-alice', email: 'alice@example.test' }, h, ({ claims }) => ({ claims, key: other }));
    assert.equal(forged.status, 400);
    assert.match(forged.text, /could not be checked/);
    const wrongAud = await tryAs({ sub: 'sub-alice', email: 'alice@example.test' }, h, ({ claims, key }) => ({ claims: { ...claims, aud: 'someone-else' }, key }));
    assert.equal(wrongAud.status, 400);
    const wrongNonce = await tryAs({ sub: 'sub-alice', email: 'alice@example.test' }, h, ({ claims, key }) => ({ claims: { ...claims, nonce: 'x' }, key }));
    assert.equal(wrongNonce.status, 400);
    h.db.prepare('UPDATE members SET disabled = 1 WHERE handle = ?').run('bob');
    assert.match((await tryAs({ sub: 's-bob', email: 'bob@example.test', email_verified: true })).text, /disabled/);
    h.db.prepare('UPDATE members SET disabled = 0 WHERE handle = ?').run('bob');
    idp.who = { sub: 'sub-alice', email: 'alice@example.test', email_verified: true };
    const reasons = h.db.prepare(`SELECT detail FROM audit WHERE action = 'sso.refused'`).all().map((r) => JSON.parse(r.detail).reason);
    assert.deepEqual(reasons, ['no_member', 'email_unverified', 'other_sub', 'token', 'token', 'token', 'disabled']);
  });

  test('the pages let a browser send its real Origin, and forms post only to the hub', async () => {
    const r = await fetch(`${h.hub.url}/auth/device`);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin');
    assert.match(r.headers.get('content-security-policy'), /form-action 'self';/);
  });

  test('a device name with markup is shown as text', async () => {
    const start = await post(`${h.hub.url}/auth/device/start`, { label: '<script>alert(1)</script>"' });
    const { confirm } = await signInBrowser(h, start.body.user_code);
    assert.ok(!confirm.text.includes('<script>'));
  });

  test('terminal endpoints refuse browsers; wrong codes are refused and limited', async () => {
    assert.equal((await post(`${h.hub.url}/auth/device/start`, {}, { origin: 'https://evil.test' })).status, 403);
    const b = browser(h.config.publicUrl);
    const bad = await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: 'BBBB-BBBB' } });
    assert.equal(bad.status, 400);
    assert.match(bad.text, /not valid or has expired/);
  });

  test('SSO keys expire, and revoking or disabling ends them', async () => {
    const { issueSsoKey, revokeSsoKeys } = await import('../src/db.mjs');
    const k = issueSsoKey(h.db, 'bob', 't', 60_000).key;
    assert.equal((await h.api(k, 'GET', '/inbox')).status, 200);
    h.db.prepare('UPDATE sso_keys SET expires_at = ? WHERE key_hash = ?').run(now() - 1, sha256(k));
    assert.equal((await h.api(k, 'GET', '/inbox')).status, 401);
    const k2 = issueSsoKey(h.db, 'bob', 't', 60_000).key;
    revokeSsoKeys(h.db, 'bob');
    assert.equal((await h.api(k2, 'GET', '/inbox')).status, 401);
  });
});

test('a refused sign-in ends at once for the terminal, so a fresh one can start', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  try {
    idp.who = { sub: 's-z', email: 'zed@example.test', email_verified: true };
    const start = await post(`${h.hub.url}/auth/device/start`, {});
    const { confirm } = await signInBrowser(h, start.body.user_code);
    assert.match(confirm.text, /No team hub member is linked to zed@example\.test.*start again in your terminal/);
    const told = await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code });
    assert.deepEqual(told.body, { error: 'access_denied', error_description: 'no team hub member is linked to that email; ask the hub admin to link it, then sign in again' });
    // The same code cannot be tried again; the admin links the email and a fresh sign-in works.
    const b = browser(h.config.publicUrl);
    assert.match((await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: start.body.user_code } })).text, /not valid or has expired/);
    h.db.prepare('UPDATE members SET email = ? WHERE handle = ?').run('zed@example.test', 'carol');
    const again = await post(`${h.hub.url}/auth/device/start`, {});
    const second = await signInBrowser(h, again.body.user_code);
    assert.match(second.confirm.text, /You are <b>carol<\/b>/);
    // A sign-in the provider did not complete (cancelled there) ends too.
    const third = await post(`${h.hub.url}/auth/device/start`, {});
    const c = browser(h.config.publicUrl);
    const v = await c(`${h.hub.url}/auth/device/verify`, { form: { user_code: third.body.user_code } });
    const state = new URL(continueLink(v.text)).searchParams.get('state');
    const back = await c(`${h.hub.url}/auth/callback?error=access_denied&state=${state}`);
    assert.equal(back.status, 400);
    assert.match((await post(`${h.hub.url}/auth/device/token`, { device_code: third.body.device_code })).body.error_description, /not completed at the identity provider/);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('the terminal can cancel a waiting sign-in', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  try {
    const start = await post(`${h.hub.url}/auth/device/start`, {});
    assert.equal((await post(`${h.hub.url}/auth/device/cancel`, { device_code: start.body.device_code }, { origin: h.config.publicUrl })).status, 403);
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'authorization_pending');
    const r = await post(`${h.hub.url}/auth/device/cancel`, { device_code: start.body.device_code });
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'expired_token');
    const b = browser(h.config.publicUrl);
    assert.match((await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: start.body.user_code } })).text, /not valid or has expired/);
    // Unknown codes are fine (cancelling twice does no harm).
    assert.equal((await post(`${h.hub.url}/auth/device/cancel`, { device_code: 'thub_dc_nope' })).status, 200);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('scripts/hub-login: a refusal ends it at once with the reason; a stop cancels at the hub', { timeout: 30_000 }, async (t) => {
  const idp = await fakeIdp();
  // A real poll interval: a stop must not wait for the script's sleep to end.
  const h = await hubWith(idp, { ssoPollSeconds: 5 });
  const script = fileURLToPath(new URL('../../plugins/team-hub/scripts/hub-login', import.meta.url));
  const run = () => {
    const p = spawn('sh', [script, h.hub.url], { env: { PATH: process.env.PATH, HOME: tmp() } });
    const r = { p, out: '', exited: new Promise((res) => p.on('exit', (code, signal) => res(code ?? signal))) };
    p.stdout.on('data', (d) => (r.out += d));
    p.stderr.on('data', (d) => (r.out += d));
    t.after(() => p.kill('SIGKILL'));
    return r;
  };
  const waitFor = async (r, re) => {
    for (let i = 0; i < 200 && !re.test(r.out); i++) await new Promise((res) => setTimeout(res, 50));
    return re.exec(r.out)?.[1];
  };
  const within = (r, ms) => Promise.race([r.exited, new Promise((res) => setTimeout(() => res('timeout'), ms))]);
  try {
    idp.who = { sub: 's-z', email: 'zed@example.test', email_verified: true };
    const one = run();
    assert.match(await waitFor(one, /Pid: +(\d+)/), /^\d+$/);
    await signInBrowser(h, await waitFor(one, /Code: +(\S+)/));
    assert.equal(await within(one, 10_000), 1, one.out);
    assert.match(one.out, /did not go through: no team hub member is linked to that email; ask the hub admin to link it, then sign in again\./);

    const two = run();
    const pid = Number(await waitFor(two, /Pid: +(\d+)/));
    const code = await waitFor(two, /Code: +(\S+)/);
    assert.equal(pid, two.p.pid);
    await new Promise((res) => setTimeout(res, 300)); // into its first sleep
    const t0 = Date.now();
    process.kill(pid, 'SIGTERM');
    assert.equal(await within(two, 10_000), 130, two.out);
    assert.ok(Date.now() - t0 < 2000, `stopped in ${Date.now() - t0} ms`);
    assert.match(two.out, /The sign-in was cancelled\./);
    const b = browser(h.config.publicUrl);
    assert.match((await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: code } })).text, /not valid or has expired/);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('scripts/hub-login: the terminal side end to end, key written 0600 and never printed', { timeout: 30_000 }, async (t) => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  const home = tmp();
  try {
    const script = fileURLToPath(new URL('../../plugins/team-hub/scripts/hub-login', import.meta.url));
    const p = spawn('sh', [script, h.hub.url], { env: { PATH: process.env.PATH, HOME: home, TEAM_HUB_DEVICE: 'ci box' } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const exited = new Promise((r) => p.on('exit', r));
    t.after(() => p.kill());
    for (let i = 0; i < 200 && !/Code: +\S+/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, new RegExp(`Open: +${h.config.publicUrl}/auth/device`));
    const code = /Code: +(\S+)/.exec(out)[1];
    const { b, confirm } = await signInBrowser(h, code);
    assert.match(confirm.text, /ci box/);
    await b(`${h.hub.url}/auth/approve`, { form: { id: field(confirm.text, 'id'), csrf: field(confirm.text, 'csrf'), decision: 'approve' } });
    assert.equal(await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 15_000))]), 0, out);
    assert.match(out, /Signed in as alice\. Key saved to .*\/\.config\/team-hub\/key, valid until \d{4}-\d\d-\d\d\./);
    const keyFile = join(home, '.config/team-hub/key');
    const key = readFileSync(keyFile, 'utf8').trim();
    assert.match(key, /^thub_k_/);
    assert.ok(!out.includes(key), 'the key is never printed');
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    assert.equal(statSync(join(home, '.config/team-hub')).mode & 0o777, 0o700);
    assert.equal((await h.api(key, 'GET', '/inbox')).body.member, 'alice');
  } finally {
    await h.close();
    await idp.close();
  }
});

test('with HUB_SSO_ONLY the admin keys stop working, SSO keys still do', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { ssoOnly: true });
  try {
    const r = await h.api('alice', 'GET', '/inbox');
    assert.equal(r.status, 401);
    assert.match(r.body.error, /SSO sign-in/);
    const { issueSsoKey } = await import('../src/db.mjs');
    const k = issueSsoKey(h.db, 'alice', 't', 60_000).key;
    assert.equal((await h.api(k, 'GET', '/inbox')).status, 200);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('only the allowed email domains may sign in', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { ssoAllowedDomains: ['corp.test'] });
  try {
    const start = await post(`${h.hub.url}/auth/device/start`, {});
    const { confirm } = await signInBrowser(h, start.body.user_code);
    assert.equal(confirm.status, 403);
    assert.match(confirm.text, /not in a domain this hub accepts/);
    assert.equal(JSON.parse(h.db.prepare(`SELECT detail FROM audit WHERE action = 'sso.refused'`).get().detail).reason, 'domain');
    // The refusal ends the sign-in: the terminal hears why (no email named) and
    // stops waiting, and the code is dead.
    const told = await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code });
    assert.equal(told.body.error, 'access_denied');
    assert.match(told.body.error_description, /email domain is not accepted/);
    assert.ok(!told.body.error_description.includes('@'));
    assert.equal((await post(`${h.hub.url}/auth/device/token`, { device_code: start.body.device_code })).body.error, 'expired_token');
  } finally {
    await h.close();
    await idp.close();
  }
});

test('an issuer ending in a slash works', async () => {
  const idp = await fakeIdp({ slash: true });
  const h = await hubWith(idp);
  try {
    const start = await post(`${h.hub.url}/auth/device/start`, {});
    const { confirm } = await signInBrowser(h, start.body.user_code);
    assert.equal(confirm.status, 200, confirm.text);
    assert.match(confirm.text, /You are <b>alice<\/b>/);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('behind a trusted proxy the limits count each forwarded client', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { trustProxy: true, ssoStartsPer10Min: 1 });
  try {
    const from = (ip) => post(`${h.hub.url}/auth/device/start`, {}, { 'x-forwarded-for': `203.0.113.9, ${ip}` });
    assert.equal((await from('198.51.100.1')).status, 200);
    assert.equal((await from('198.51.100.2')).status, 200);
    assert.equal((await from('198.51.100.1')).status, 429);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('sign-in starts and code tries are limited per address', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { ssoStartsPer10Min: 3, ssoCodeTriesPer10Min: 3 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post(`${h.hub.url}/auth/device/start`, {})).status, 200);
    assert.equal((await post(`${h.hub.url}/auth/device/start`, {})).status, 429);
    const b = browser(h.config.publicUrl);
    for (let i = 0; i < 3; i++) assert.equal((await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: 'BBBB-BBBB' } })).status, 400);
    assert.equal((await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: 'BBBB-BBBB' } })).status, 429);
  } finally {
    await h.close();
    await idp.close();
  }
});

test('a hub with no SSO set up says so', async () => {
  const h = await hubWith(null);
  try {
    const r = await post(`${h.hub.url}/auth/device/start`, {});
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'sso_not_configured');
    assert.equal((await h.api('alice', 'GET', '/inbox')).status, 200);
  } finally {
    await h.close();
  }
});

test('ID token checks', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e1' }] };
  const t = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://idp', aud: 'c', sub: 's', exp: t + 60, iat: t, nonce: 'n' };
  const es = (c, alg = 'ES256') => {
    const h = b64u({ alg, kid: 'e1' });
    const p = b64u(c);
    return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const opts = { issuer: 'https://idp', clientId: 'c', nonce: 'n' };
  assert.equal(verifyIdToken(es(claims), jwks, opts).sub, 's');
  assert.throws(() => verifyIdToken(es({ ...claims, exp: t - 600 }), jwks, opts), /expired/);
  assert.throws(() => verifyIdToken(es({ ...claims, iss: 'https://evil' }), jwks, opts), /another issuer/);
  assert.throws(() => verifyIdToken(es({ ...claims, aud: ['c', 'd'] }), jwks, opts), /another client/);
  const none = `${b64u({ alg: 'none' })}.${b64u(claims)}.`;
  assert.throws(() => verifyIdToken(none, jwks, opts), /not accepted/);
  const hs = `${b64u({ alg: 'HS256' })}.${b64u(claims)}.abc`;
  assert.throws(() => verifyIdToken(hs, jwks, opts), /not accepted/);
});

describe('who can ask whom', () => {
  test('default "everyone": anyone may ask anyone, as before', async () => {
    const h = await hubWith(null);
    try {
      const a = await h.mcp('alice');
      const r = await a.call('ask_teammate', { to: 'carol', topic: 't', question: 'q' });
      assert.match(r.structuredContent?.request_id ?? '', /^req_/);
      await a.close();
    } finally {
      await h.close();
    }
  });

  test('"team": only people who share a project team; others look like no such member', async () => {
    const h = await hubWith(null, { askScope: 'team' });
    try {
      h.db.prepare(`INSERT INTO team_members (team, member) VALUES ('core','alice'), ('core','bob'), ('ops','carol')`).run();
      const a = await h.mcp('alice');
      const toBob = await a.call('ask_teammate', { to: 'bob', topic: 't', question: 'q' });
      assert.match(toBob.structuredContent?.request_id ?? '', /^req_/);
      const toCarol = await a.call('ask_teammate', { to: 'carol', topic: 't', question: 'q' });
      const toNobody = await a.call('ask_teammate', { to: 'nobody', topic: 't', question: 'q' });
      assert.equal(toCarol.text.replace('carol', 'X'), toNobody.text.replace('nobody', 'X'));
      const list = await a.call('list_teammates');
      assert.match(list.text, /^bob \(bob\)/m);
      assert.doesNotMatch(list.text, /carol/);
      assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM requests WHERE recipient = 'carol'`).get().n, 0);
      // Carol, in no shared team, cannot ask alice either.
      const c = await h.mcp('carol');
      assert.match((await c.call('ask_teammate', { to: 'alice', topic: 't', question: 'q' })).text, /No active teammate "alice"/);
      await a.close();
      await c.close();
    } finally {
      await h.close();
    }
  });
});

test('a first-version database gains the SSO columns and tables when the hub opens it', async () => {
  const { openDb: openOld } = await import('./fixtures/db-v1.mjs');
  const path = join(tmp(), 'old.db');
  const old = openOld(path);
  old.prepare('INSERT INTO members (handle, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)').run('zoe', 'Zoe', sha256('t'), now());
  old.close();
  const db = openDb(path);
  const cols = db.prepare(`SELECT name FROM pragma_table_info('members')`).all().map((c) => c.name);
  assert.ok(cols.includes('email') && cols.includes('sso_sub'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sso_keys').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM team_members').get().n, 0);
  assert.equal(db.prepare('SELECT handle FROM members').get().handle, 'zoe');
  db.close();
});
