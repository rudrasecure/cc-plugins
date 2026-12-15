// Test helpers shared by the SSO and session tests: a fake OpenID
// Connect provider, a hub with three members, and an honest browser.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openDb, sha256, now } from '../src/db.mjs';
import { startHub, loadConfig } from '../src/server.mjs';

const dirs = [];
export const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'team-hub-p4-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// ---------------------------------------------------------------- fake IdP
export const b64u = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
export function signJwt(claims, key, kid, alg = 'RS256') {
  const h = b64u({ alg, kid, typ: 'JWT' });
  const p = b64u(claims);
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}
export async function fakeIdp({ slash = false } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const codes = new Map();
  const idp = { who: { sub: 'sub-alice', email: 'alice@example.test', email_verified: true }, privateKey, tamper: null, calls: [] };
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, idp.url);
    idp.calls.push(url.pathname);
    const send = (s, b) => (res.writeHead(s, { 'content-type': 'application/json' }), res.end(JSON.stringify(b)));
    if (url.pathname === '/.well-known/openid-configuration')
      return send(200, { issuer: idp.iss, authorization_endpoint: `${idp.url}/authorize`, token_endpoint: `${idp.url}/token`, jwks_uri: `${idp.url}/jwks` });
    if (url.pathname === '/jwks') return send(200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      // The person signs in at once as idp.who.
      const q = url.searchParams;
      const code = randomBytes(8).toString('hex');
      codes.set(code, { nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), client: q.get('client_id') });
      const back = new URL(q.get('redirect_uri'));
      back.search = new URLSearchParams({ code, state: q.get('state') }).toString();
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const c = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      if (!c || f.get('client_secret') !== 'shh' || f.get('redirect_uri') !== c.redirect) return send(400, { error: 'invalid_grant' });
      if (createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant' });
      const t = Math.floor(Date.now() / 1000);
      let claims = { iss: idp.iss, aud: c.client, iat: t, exp: t + 300, nonce: c.nonce, ...idp.who };
      let key = privateKey;
      if (idp.tamper) ({ claims, key } = idp.tamper({ claims, key }));
      return send(200, { access_token: 'at', token_type: 'Bearer', id_token: signJwt(claims, key, 'k1') });
    }
    send(404, {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  idp.url = `http://127.0.0.1:${srv.address().port}`;
  idp.iss = slash ? `${idp.url}/` : idp.url;
  idp.close = () => new Promise((r) => (srv.closeAllConnections?.(), srv.close(r)));
  return idp;
}

// ---------------------------------------------------------------- hub
export async function hubWith(idp, over = {}) {
  const dir = tmp();
  // The public URL must be known before the hub starts: take a free port.
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const config = {
    ...loadConfig({}),
    dbPath: join(dir, 'hub.db'),
    port,
    publicUrl: `http://127.0.0.1:${port}`,
    ssoIssuer: idp?.iss ?? '',
    ssoClientId: 'team-hub',
    ssoClientSecret: idp ? 'shh' : '',
    ssoKeyDays: 30,
    ssoPollSeconds: 1,
    ssoStartsPer10Min: 1000,
    ssoCodeTriesPer10Min: 1000,
    maxOpenPerPair: 100,
    maxAsksPerHour: 100,
    ...over,
  };
  const db = openDb(config.dbPath);
  const hub = await startHub(config, { db });
  const tokens = {};
  for (const [h, email] of [['alice', 'alice@example.test'], ['bob', 'bob@example.test'], ['carol', null]]) {
    tokens[h] = `thub_${randomBytes(16).toString('hex')}`;
    db.prepare('INSERT INTO members (handle, display_name, token_hash, created_at, email) VALUES (?, ?, ?, ?, ?)').run(h, h, sha256(tokens[h]), now(), email);
  }
  const api = async (tok, method, path, body) => {
    const res = await fetch(`${hub.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens[tok] ?? tok}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const mcp = async (who) => {
    const client = new Client({ name: `t-${who}`, version: '1' }, { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[who]}` } } }));
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { ...r, text: r.content.map((c) => c.text).join('\n') };
    };
    return { call, close: () => client.close() };
  };
  return { hub, db, tokens, api, mcp, config, close: () => hub.close() };
}

// A browser: follows nothing by itself, keeps cookies, and sends Origin on a
// form post as a real one does: "null" when the page it came from said
// Referrer-Policy: no-referrer.
export function browser(origin) {
  const jar = new Map();
  let lastPolicy = '';
  return async (url, { form, origin: o = origin } = {}) => {
    const headers = {};
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      if (o) headers.origin = lastPolicy === 'no-referrer' && o === origin ? 'null' : o;
    }
    const r = await fetch(url, { method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form).toString() : undefined, redirect: 'manual' });
    lastPolicy = r.headers.get('referrer-policy') ?? '';
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const [k, v] = kv.split('=');
      if (/Max-Age=0/.test(c)) jar.delete(k);
      else jar.set(k, v);
    }
    return { status: r.status, location: r.headers.get('location'), text: await r.text() };
  };
}

export const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
export const continueLink = (html) => /id="continue" href="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&');
export const field = (html, name) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

// Runs the browser half: code -> provider -> confirm page. Answers the
// confirm page's html and the browser, ready to approve.
export async function signInBrowser(h, userCode, b = browser(h.config.publicUrl)) {
  assert.equal((await b(`${h.hub.url}/auth/device`)).status, 200);
  const v = await b(`${h.hub.url}/auth/device/verify`, { form: { user_code: userCode.toLowerCase().replace('-', ' ') } });
  assert.equal(v.status, 200, v.text);
  const atIdp = await b(continueLink(v.text));
  assert.equal(atIdp.status, 302);
  const confirm = await b(atIdp.location);
  return { b, confirm };
}
