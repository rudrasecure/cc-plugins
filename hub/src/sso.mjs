// Sign in with company SSO (any OpenID Connect provider).
//
// A device-style flow, like `gh auth login`, so it works over SSH and the
// key never passes through a Claude session:
//
//   1. hub-login (on the member's machine): POST /auth/device/start
//      -> a secret device_code, a short user_code and a URL.
//   2. The member opens the URL in a browser and types the user_code.
//      The hub sends the browser to the company's identity provider
//      (authorization code flow, PKCE, state, nonce).
//   3. /auth/callback: the hub swaps the code for an ID token, checks its
//      signature, issuer, audience, expiry and nonce, and finds the member
//      whose email the admin linked (`admin.mjs email`). The browser then
//      shows who is signing in, the device's name and the code, and asks
//      for one more click (so nobody can sign you in on their machine by
//      sending you a link).
//   4. hub-login polls POST /auth/device/token and gets an expiring key,
//      which it writes to ~/.config/team-hub/key.
//
// Pending sign-ins live in memory only: a restart cancels them.
import { constants, createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySig } from 'node:crypto';
import { audit, issueSsoKey, now, sha256 } from './db.mjs';
import { checkCode, groupSecret, newSecret, otpauthUri } from './totp.mjs';
import { renderDashboard } from './dashboard.mjs';

const FLOW_TTL_MS = 10 * 60_000;
const MAX_FLOWS = 1000;
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels, no look-alikes
const CLOCK_SKEW_S = 120;
const ADMIN_SESSION_MS = 2 * 3600_000; // the admin cookie rides plain HTTP on the office LAN: keep it short

// The client's address: the socket's, or behind a trusted proxy
// (HUB_TRUST_PROXY=1) the last address the proxy added to X-Forwarded-For.
export function clientIp(req, config) {
  if (config.trustProxy) {
    const last = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function ssoConfigured(config) {
  return !!(config.ssoIssuer && config.ssoClientId && config.ssoClientSecret && config.publicUrl);
}

const b64u = (s) => Buffer.from(s, 'base64url');
const rand = (n = 24) => randomBytes(n).toString('base64url');
const same = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const userCode = () => {
  const b = randomBytes(8);
  const c = [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};
const normCode = (s) => {
  const c = String(s ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : '';
};
const cleanLabel = (s) => String(s ?? '').replace(/[^\p{L}\p{N} ._@()-]/gu, '').trim().slice(0, 60) || 'unnamed device';

// ------------------------------------------------------------ ID tokens

const ALGS = {
  RS256: { hash: 'sha256' },
  RS384: { hash: 'sha384' },
  RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: true },
  ES256: { hash: 'sha256', ec: true },
  ES384: { hash: 'sha384', ec: true },
};

// Checks an ID token's signature against the provider's keys, and its
// issuer, audience, time and nonce. Returns its claims or throws.
export function verifyIdToken(token, jwks, { issuer, clientId, nonce, at = Date.now() }) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) throw new Error('malformed ID token');
  const [h, p, s] = parts;
  const header = JSON.parse(b64u(h).toString('utf8'));
  const claims = JSON.parse(b64u(p).toString('utf8'));
  const alg = ALGS[header.alg];
  if (!alg) throw new Error(`ID token algorithm ${header.alg} not accepted`);
  const keys = (jwks?.keys ?? []).filter(
    (k) => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === header.alg)
  );
  const data = Buffer.from(`${h}.${p}`);
  const ok = keys.some((k) => {
    try {
      const key = createPublicKey({ key: k, format: 'jwk' });
      const opts = alg.ec ? { key, dsaEncoding: 'ieee-p1363' } : alg.pss ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : key;
      return verifySig(alg.hash, data, opts, b64u(s));
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error('ID token signature does not verify');
  const t = Math.floor(at / 1000);
  if (claims.iss !== issuer) throw new Error('ID token from another issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) throw new Error('ID token for another client');
  if (aud.length > 1 && claims.azp !== clientId) throw new Error('ID token for another client');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < t) throw new Error('ID token expired');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_S > t) throw new Error('ID token from the future');
  if (!same(claims.nonce, nonce)) throw new Error('ID token nonce does not match');
  if (!claims.sub) throw new Error('ID token without a subject');
  return claims;
}

// ------------------------------------------------------------ the flow

export function makeSso({ db, config, fetchImpl = fetch }) {
  const flows = new Map(); // sha256(device_code) -> flow
  const byUser = new Map(); // user_code -> sha256(device_code)
  const logins = new Map(); // state -> { hash, nonce, verifier, cookie }
  const confirms = new Map(); // confirm id -> { hash, member, email, cookie, csrf }
  const adminSessions = new Map(); // sha256(cookie) -> { member, expires }
  const enrols = new Map(); // id -> { member, secret, cookie, csrf, created }: approval-code setups waiting for their first code
  const hits = new Map(); // `${kind}:${ip}` -> { n, since }
  const POLL_INTERVAL_S = config.ssoPollSeconds ?? 5;
  let discovery = null;
  let jwks = null;
  let jwksAt = 0;

  const issuer = String(config.ssoIssuer ?? '').replace(/\/$/, '');
  const publicUrl = String(config.publicUrl ?? '').replace(/\/$/, '');
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : '';
  const redirectUri = `${publicUrl}/auth/callback`;
  const isHttps = publicUrl.startsWith('https://');

  const limited = (kind, ip, max) => {
    const k = `${kind}:${ip}`;
    const t = now();
    let e = hits.get(k);
    if (!e || t - e.since > 600_000) hits.set(k, (e = { n: 0, since: t }));
    e.n += 1;
    return e.n > max;
  };

  const sweep = setInterval(() => {
    const t = now();
    for (const [h, f] of flows) if (f.expires < t) (flows.delete(h), byUser.delete(f.userCode));
    for (const [k, l] of logins) if (l.created + FLOW_TTL_MS < t) logins.delete(k);
    for (const [k, c] of confirms) if (c.created + FLOW_TTL_MS < t) confirms.delete(k);
    for (const [k, c] of enrols) if (c.created + FLOW_TTL_MS < t) enrols.delete(k);
    for (const [k, e] of hits) if (t - e.since > 600_000) hits.delete(k);
    for (const [k, a] of adminSessions) if (a.expires < t) adminSessions.delete(k);
  }, 60_000);
  sweep.unref();

  async function getJson(url, init) {
    const ac = AbortSignal.timeout(10_000);
    const r = await fetchImpl(url, { ...init, signal: ac });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(body.error_description || body.error || `HTTP ${r.status}`), { status: r.status });
    return body;
  }
  async function provider() {
    if (discovery && discovery.at > now() - 3600_000) return discovery.doc;
    const doc = await getJson(`${issuer}/.well-known/openid-configuration`);
    if (String(doc.issuer).replace(/\/$/, '') !== issuer) throw new Error('the provider names another issuer');
    discovery = { doc, at: now() };
    return doc;
  }
  async function keys(kid, force = false) {
    const doc = await provider();
    const stale = !jwks || now() - jwksAt > 3600_000;
    const unknownKid = kid && jwks && !jwks.keys?.some((k) => k.kid === kid) && now() - jwksAt > 60_000;
    if (stale || unknownKid || force) {
      jwks = await getJson(doc.jwks_uri);
      jwksAt = now();
    }
    return jwks;
  }

  // ---------------- pages
  const page = (res, status, title, body, extraHeaders = {}) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // same-origin, not no-referrer: under no-referrer a browser sends
      // "Origin: null" on the pages' own form posts, which the hub refuses.
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      // Forms post only here. The provider is reached by a link, so no
      // form-action rule has to allow it (or the hops of a federated login).
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      ...extraHeaders,
    });
    res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}h1{font-size:1.3rem}code,.code{font:600 1.2rem ui-monospace,monospace;letter-spacing:.1em}input{font:600 1.2rem ui-monospace,monospace;padding:.4rem;width:10rem;text-transform:uppercase}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}.warn{background:#fff6e0;border:1px solid #e8c66a;padding:.6rem .8rem;border-radius:6px}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`);
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const cookieOf = (req) => /(?:^|;\s*)thub_sso=([A-Za-z0-9_-]{20,})/.exec(String(req.headers.cookie ?? ''))?.[1] ?? '';
  const setCookie = (v) => `thub_sso=${v}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=900${isHttps ? '; Secure' : ''}`;
  const clearCookie = `thub_sso=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`;
  const sameOrigin = (req) => same(req.headers.origin, publicOrigin);
  const adminCookie = (v, maxAge) => `thub_admin=${v}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
  const adminCookieOf = (req) => /(?:^|;\s*)thub_admin=([A-Za-z0-9_-]{20,})/.exec(String(req.headers.cookie ?? ''))?.[1] ?? '';

  // The authorize URL for a sign-in that comes back to /auth/callback.
  async function authorizeUrl(state, nonce, verifier) {
    const doc = await provider();
    const auth = new URL(doc.authorization_endpoint);
    auth.search = new URLSearchParams({
      response_type: 'code',
      client_id: config.ssoClientId,
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'login',
    }).toString();
    return auth.toString();
  }

  // ---------------- the admin page
  // Only a browser that signed in with the provider as a member named in
  // HUB_ADMINS gets it, by a cookie for /admin. Bearer tokens are never
  // looked at here, so no member's agent can read the page.
  async function handleAdmin(req, res, url) {
    const path = url.pathname;
    if (!ssoConfigured(config)) return page(res, 503, 'Team hub admin', '<p>The admin page needs SSO set up on this hub.</p>');
    if (path === '/admin/login' && req.method === 'GET') {
      if (limited('admin', clientIp(req, config), config.ssoStartsPer10Min ?? 10)) return page(res, 429, 'Team hub admin', '<p>Too many tries. Wait 10 minutes.</p>');
      const state = rand();
      const nonce = rand();
      const verifier = rand(32);
      const cookie = rand();
      logins.set(state, { kind: 'admin', nonce, verifier, cookie: sha256(cookie), created: now() });
      res.writeHead(302, { location: await authorizeUrl(state, nonce, verifier), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': setCookie(cookie) });
      return res.end();
    }
    const sid = adminCookieOf(req);
    const a = sid ? adminSessions.get(sha256(sid)) : null;
    const member = a && a.expires > now() ? db.prepare('SELECT handle FROM members WHERE handle = ? AND disabled = 0').get(a.member) : null;
    const isAdmin = !!member && (config.admins ?? []).includes(member.handle);
    if (path === '/admin/logout' && req.method === 'POST') {
      if (!sameOrigin(req)) return page(res, 403, 'Team hub admin', '<p>This form must be sent from the hub\'s own page.</p>');
      if (sid) adminSessions.delete(sha256(sid));
      return page(res, 200, 'Signed out', '<p>Signed out of the admin page. <a href="/admin">Sign in again</a></p>', { 'set-cookie': adminCookie('', 0) });
    }
    if (path !== '/admin' || req.method !== 'GET') return page(res, 404, 'Team hub admin', '<p>Not found.</p>');
    if (!isAdmin) {
      if (sid) adminSessions.delete(sha256(sid));
      return page(res, 200, 'Team hub admin', '<p>Sign in with your company account to see the team hub.</p><p><a id="continue" href="/admin/login">Sign in</a></p>');
    }
    const html = renderDashboard(db, { admin: member.handle, expires: a.expires });
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    return res.end(html);
  }

  async function readBody(req, max = 8192) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > max) throw Object.assign(new Error('body too large'), { status: 413 });
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const type = String(req.headers['content-type'] ?? '');
    if (type.startsWith('application/json')) {
      try {
        const v = JSON.parse(text || '{}');
        return v && typeof v === 'object' ? v : {};
      } catch {
        return {};
      }
    }
    return Object.fromEntries(new URLSearchParams(text));
  }

  const codeForm = (msg = '') =>
    `${msg ? `<p class="warn">${esc(msg)}</p>` : ''}<p>Type the code that <code>hub-login</code> (or <code>/hub login</code>) showed in your terminal.</p>
<form method="post" action="/auth/device/verify"><input name="user_code" autocomplete="off" autofocus placeholder="XXXX-XXXX" maxlength="9"> <button>Continue</button></form>
<p>If you did not just start a sign-in yourself, close this page.</p>`;

  // The secret is shown as text: type it into the authenticator app as a
  // "setup key" (time-based). The link opens the app on a phone that reads it.
  const enrolForm = (id, e, msg = '', warn = '') =>
    `${msg ? `<p class="warn">${esc(msg)}</p>` : ''}${warn}<p>You are <b>${esc(e.member)}</b>.</p>
<p>1. In your authenticator app, add an account by <b>setup key</b> (sometimes "enter a key manually"), time-based, with this key:</p>
<p class="code">${esc(groupSecret(e.secret))}</p>
<p>Account name: <b>${esc(`Team hub (${e.member})`)}</b>. On a phone, this link may open the app directly: <a href="${esc(otpauthUri(e.secret, e.member))}">add to authenticator</a>.</p>
<p>2. Type the 6-digit code the app shows now:</p>
<form method="post" action="/auth/code/confirm"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="csrf" value="${esc(e.csrf)}">
<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" autofocus placeholder="123456"> <button>Turn on</button></form>
<p class="warn">Keep this key only in the app. Anyone who has it can make your codes.</p>`;

  // ---------------- routes
  async function handle(req, res, url) {
    const ip = clientIp(req, config);
    const path = url.pathname;
    if (!ssoConfigured(config)) {
      return path.startsWith('/auth/device/') && req.method === 'POST'
        ? json(res, 503, { error: 'sso_not_configured', error_description: 'This hub has no SSO set up; ask the admin for a key instead.' })
        : page(res, 503, 'Team hub sign-in', '<p>This hub has no SSO set up.</p>');
    }

    // --- terminal side (JSON, no browser)
    if (path === '/auth/device/start' && req.method === 'POST') {
      if (req.headers.origin) return json(res, 403, { error: 'browser origins are not allowed' });
      if (limited('start', ip, config.ssoStartsPer10Min ?? 10)) return json(res, 429, { error: 'slow_down', error_description: 'too many sign-ins started; wait 10 minutes' });
      if (flows.size >= MAX_FLOWS) return json(res, 503, { error: 'busy' });
      const body = await readBody(req);
      const deviceCode = `thub_dc_${rand()}`;
      let code = userCode();
      while (byUser.has(code)) code = userCode();
      const hash = sha256(deviceCode);
      flows.set(hash, { userCode: code, label: cleanLabel(body.label), ip, created: now(), expires: now() + FLOW_TTL_MS, status: 'pending', member: null, lastPoll: 0 });
      byUser.set(code, hash);
      return json(res, 200, {
        device_code: deviceCode,
        user_code: code,
        verification_uri: `${publicUrl}/auth/device`,
        expires_in: FLOW_TTL_MS / 1000,
        interval: POLL_INTERVAL_S,
      });
    }
    if (path === '/auth/device/token' && req.method === 'POST') {
      if (req.headers.origin) return json(res, 403, { error: 'browser origins are not allowed' });
      const body = await readBody(req);
      const hash = sha256(String(body.device_code ?? ''));
      const f = flows.get(hash);
      if (!f || f.expires < now()) return json(res, 400, { error: 'expired_token' });
      if (now() - f.lastPoll < (POLL_INTERVAL_S - 1) * 1000) {
        f.lastPoll = now();
        return json(res, 400, { error: 'slow_down' });
      }
      f.lastPoll = now();
      if (f.status === 'denied' || f.status === 'refused') {
        flows.delete(hash);
        byUser.delete(f.userCode);
        return json(res, 400, { error: 'access_denied', error_description: f.why ?? 'the sign-in was cancelled in the browser' });
      }
      if (f.status !== 'approved') return json(res, 400, { error: 'authorization_pending' });
      flows.delete(hash);
      byUser.delete(f.userCode);
      const m = db.prepare('SELECT handle FROM members WHERE handle = ? AND disabled = 0').get(f.member);
      if (!m) return json(res, 400, { error: 'access_denied' });
      const issued = issueSsoKey(db, m.handle, f.label, config.ssoKeyDays * 86400_000);
      audit(db, m.handle, 'sso.key_issued', null, { label: f.label, expiresAt: issued.expiresAt });
      return json(res, 200, { key: issued.key, member: m.handle, expiresAt: issued.expiresAt });
    }
    // The terminal gives up on a sign-in (hub-login stopped, /hub login --restart).
    if (path === '/auth/device/cancel' && req.method === 'POST') {
      if (req.headers.origin) return json(res, 403, { error: 'browser origins are not allowed' });
      const body = await readBody(req);
      const hash = sha256(String(body.device_code ?? ''));
      const f = flows.get(hash);
      if (f) (flows.delete(hash), byUser.delete(f.userCode));
      return json(res, 200, { ok: true });
    }

    // --- browser side
    if (path === '/auth/device' && req.method === 'GET') return page(res, 200, 'Sign in to the team hub', codeForm());

    // Approval code setup: only after a fresh company sign-in in a browser,
    // so a member's key (or anything holding it) can never set or change it.
    // Only over https (or on this machine), because the page shows the
    // secret, unless the admin accepts plain http (HUB_CODE_SETUP_OVER_HTTP=1).
    const isLoopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(publicUrl);
    if (path.startsWith('/auth/code') && !isHttps && !isLoopback && !config.codeSetupOverHttp) {
      return page(res, 403, 'Set up your approval code', '<p>Approval codes are set up only over https, because this page shows the code\'s secret. Ask the hub admin to turn on https, or to set your code up with <code>admin code-set</code>.</p>');
    }
    const httpWarning = isHttps || isLoopback ? '' : '<p class="warn">This hub uses plain http: the key below crosses the network unencrypted. Set it up on the office network you trust (wired if you can), not on guest Wi-Fi or a VPN you don\'t control. If you think it was seen, set it up again: a new key replaces the old one.</p>';
    if (path === '/auth/code' && req.method === 'GET') {
      return page(
        res,
        200,
        'Set up your approval code',
        `<p>With an approval code, sending an answer (or a decline reason) in your name needs a 6-digit code from an authenticator app on your phone, so your hub key alone cannot send answers for you. (It can still ask questions as you; you confirm those in Claude Code.)</p>
<p>You need an authenticator app (Google Authenticator, Microsoft Authenticator, Zoho OneAuth, 1Password, …). Setting up again replaces your old code.</p>
<p><a id="continue" href="/auth/code/login">Continue to your company sign-in</a></p>`
      );
    }
    if (path === '/auth/code/login' && req.method === 'GET') {
      if (limited('enrol', ip, config.ssoStartsPer10Min ?? 10)) return page(res, 429, 'Set up your approval code', '<p>Too many tries. Wait 10 minutes.</p>');
      const state = rand();
      const nonce = rand();
      const verifier = rand(32);
      const cookie = rand();
      logins.set(state, { kind: 'code', nonce, verifier, cookie: sha256(cookie), created: now() });
      res.writeHead(302, { location: await authorizeUrl(state, nonce, verifier), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': setCookie(cookie) });
      return res.end();
    }
    if (path === '/auth/code/confirm' && req.method === 'POST') {
      if (!sameOrigin(req)) return page(res, 403, 'Set up your approval code', '<p>This form must be sent from the hub\'s own page.</p>');
      if (limited('enrol-code', ip, config.ssoCodeTriesPer10Min ?? 20)) return page(res, 429, 'Set up your approval code', '<p>Too many tries. Wait 10 minutes.</p>');
      const body = await readBody(req);
      const e = enrols.get(String(body.id ?? ''));
      if (!e || e.created + FLOW_TTL_MS < now() || !same(sha256(cookieOf(req)), e.cookie) || !same(body.csrf, e.csrf)) {
        return page(res, 400, 'Set up your approval code', '<p>This page has expired. <a href="/auth/code">Start again</a>.</p>');
      }
      const step = checkCode(e.secret, body.code, now());
      if (step == null) return page(res, 400, 'Set up your approval code', enrolForm(body.id, e, 'That code is not right. Check the key you typed and your phone\'s clock, then type the current code.', httpWarning));
      enrols.delete(String(body.id));
      const old = db.prepare('SELECT totp_secret FROM members WHERE handle = ?').get(e.member);
      db.prepare('UPDATE members SET totp_secret = ?, totp_step = ?, totp_fails = 0, totp_recent = 0 WHERE handle = ?').run(e.secret, step, e.member);
      audit(db, e.member, 'approval_code.set', null, { replaced: !!old?.totp_secret, via: 'sso' });
      return page(
        res,
        200,
        'Approval code is on',
        `<p>Done, <b>${esc(e.member)}</b>. From now on, sending an answer or a decline reason in your name needs the current code from your authenticator app. Claude Code asks for it when you accept.</p><p>Lost your phone? Ask the hub admin to reset it, then set it up again here.</p>`,
        { 'set-cookie': clearCookie }
      );
    }
    if (path === '/auth/device/verify' && req.method === 'POST') {
      if (!sameOrigin(req)) return page(res, 403, 'Team hub sign-in', '<p>This form must be sent from the hub\'s own page.</p>');
      if (limited('code', ip, config.ssoCodeTriesPer10Min ?? 20)) return page(res, 429, 'Team hub sign-in', '<p>Too many tries. Wait 10 minutes.</p>');
      const body = await readBody(req);
      const code = normCode(body.user_code);
      const hash = byUser.get(code);
      const f = hash && flows.get(hash);
      if (!f || f.status !== 'pending' || f.expires < now()) return page(res, 400, 'Sign in to the team hub', codeForm('That code is not valid or has expired. Start again in your terminal if needed.'));
      const state = rand();
      const nonce = rand();
      const verifier = rand(32);
      const cookie = rand();
      logins.set(state, { kind: 'device', hash, nonce, verifier, cookie: sha256(cookie), created: now() });
      const auth = await authorizeUrl(state, nonce, verifier);
      return page(
        res,
        200,
        'Sign in to the team hub',
        `<p>Code <span class="code">${esc(f.userCode)}</span> for <b>${esc(f.label)}</b>.</p><p><a id="continue" href="${esc(auth)}" rel="noreferrer">Continue to your company sign-in</a></p>`,
        { 'set-cookie': setCookie(cookie) }
      );
    }
    if (path === '/auth/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state') ?? '';
      const l = logins.get(state);
      logins.delete(state);
      if (!l || !same(sha256(cookieOf(req)), l.cookie)) return page(res, 400, 'Team hub sign-in', '<p>This sign-in was not started in this browser, or it has expired. Start again in your terminal.</p>');
      // The admin page signs in through here too (the provider has
      // one registered redirect); it has no device flow behind it.
      const isAdmin = l.kind === 'admin';
      const isEnrol = l.kind === 'code';
      const f = isAdmin || isEnrol ? null : flows.get(l.hash);
      if (!isAdmin && !isEnrol && (!f || f.status !== 'pending' || f.expires < now())) return page(res, 400, 'Team hub sign-in', '<p>This sign-in has expired. Start again in your terminal.</p>');
      // A sign-in that fails here is over: the terminal hears why at its next
      // poll and stops waiting, so a fresh sign-in can start at once.
      const fail = (why) => {
        if (!f) return;
        f.status = 'refused';
        f.why = why;
      };
      if (url.searchParams.get('error')) {
        fail('the sign-in was not completed at the identity provider');
        return page(res, 400, 'Team hub sign-in', `<p>The sign-in was not completed (${esc(url.searchParams.get('error'))}). Start again in your terminal.</p>`);
      }
      let claims;
      try {
        const doc = await provider();
        const tok = await getJson(doc.token_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: url.searchParams.get('code') ?? '',
            redirect_uri: redirectUri,
            client_id: config.ssoClientId,
            client_secret: config.ssoClientSecret,
            code_verifier: l.verifier,
          }).toString(),
        });
        const head = JSON.parse(b64u(String(tok.id_token ?? '').split('.')[0] || 'e30').toString('utf8'));
        const opts = { issuer: (await provider()).issuer, clientId: config.ssoClientId, nonce: l.nonce };
        try {
          claims = verifyIdToken(tok.id_token, await keys(head.kid), opts);
        } catch (e) {
          if (!/signature/.test(e.message)) throw e;
          claims = verifyIdToken(tok.id_token, await keys(head.kid, true), opts); // the provider may have rotated keys
        }
      } catch (e) {
        audit(db, 'hub', 'sso.refused', null, { reason: 'token', detail: String(e.message).slice(0, 120) });
        fail('the identity provider\'s answer could not be checked; tell the hub admin');
        return page(res, 400, 'Team hub sign-in', '<p>The identity provider\'s answer could not be checked. Start again, or tell the hub admin.</p>');
      }

      const email = String(claims[config.ssoEmailClaim] ?? '').trim().toLowerCase();
      // What the terminal is told names no email: whoever holds the device code
      // need not be the person who signed in.
      const told = {
        no_email: 'the identity provider sent no email address',
        email_unverified: 'the email address is not verified with the identity provider',
        domain: 'that email domain is not accepted by this hub',
        no_member: 'no team hub member is linked to that email; ask the hub admin to link it, then sign in again',
        other_sub: 'that email is linked to a different sign-in; ask the hub admin',
        disabled: 'this team hub member is disabled',
      };
      const refuse = (reason, msg) => {
        audit(db, 'hub', 'sso.refused', null, { reason, email_sha: email ? sha256(email) : null });
        fail(told[reason]);
        return page(res, 403, 'Team hub sign-in', `<p>${msg}</p>`);
      };
      if (!email.includes('@')) return refuse('no_email', 'Your identity provider did not send an email address.');
      if (claims.email_verified === false || claims.email_verified === 'false') return refuse('email_unverified', 'Your email address is not verified with the identity provider.');
      if (config.ssoAllowedDomains.length && !config.ssoAllowedDomains.includes(email.split('@').pop()))
        return refuse('domain', `${esc(email)} is not in a domain this hub accepts.`);
      const bySub = db.prepare('SELECT handle, disabled, email, sso_sub FROM members WHERE sso_sub = ?').get(String(claims.sub));
      const m = bySub ?? db.prepare('SELECT handle, disabled, email, sso_sub FROM members WHERE email = ?').get(email);
      if (!m) return refuse('no_member', `No team hub member is linked to ${esc(email)}. Ask the hub admin to link it (<code>admin.mjs email &lt;handle&gt; ${esc(email)}</code>), then start again in your terminal.`);
      if (m.sso_sub && m.sso_sub !== String(claims.sub)) return refuse('other_sub', `${esc(email)} is linked to a different sign-in. Ask the hub admin.`);
      if (m.disabled) return refuse('disabled', 'This team hub member is disabled.');
      if (!m.sso_sub) {
        db.prepare('UPDATE members SET sso_sub = ? WHERE handle = ? AND sso_sub IS NULL').run(String(claims.sub), m.handle);
        audit(db, m.handle, 'sso.linked', null, { email_sha: sha256(email) });
      }
      if (isEnrol) {
        const id = rand();
        const e = { member: m.handle, secret: newSecret(), cookie: l.cookie, csrf: rand(), created: now() };
        enrols.set(id, e);
        return page(res, 200, 'Set up your approval code', enrolForm(id, e, '', httpWarning));
      }
      if (isAdmin) {
        if (!(config.admins ?? []).includes(m.handle)) {
          audit(db, m.handle, 'admin.refused', null, {});
          return page(res, 403, 'Team hub admin', `<p>${esc(m.handle)} is not an admin of this hub.</p>`, { 'set-cookie': clearCookie });
        }
        const sid = rand(32);
        adminSessions.set(sha256(sid), { member: m.handle, expires: now() + ADMIN_SESSION_MS });
        audit(db, m.handle, 'admin.signed_in', null, { ip });
        res.writeHead(303, { location: '/admin', 'cache-control': 'no-store', 'set-cookie': [clearCookie, adminCookie(sid, ADMIN_SESSION_MS / 1000)] });
        return res.end();
      }
      const id = rand();
      const csrf = rand();
      confirms.set(id, { hash: l.hash, member: m.handle, email, cookie: l.cookie, csrf, created: now() });
      const when = new Date(f.created).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
      return page(
        res,
        200,
        'Sign in a Claude Code device?',
        `<p>You are <b>${esc(m.handle)}</b> (${esc(email)}).</p>
<p>Device: <b>${esc(f.label)}</b><br>Code: <span class="code">${esc(f.userCode)}</span><br>Started ${esc(when)} from ${esc(f.ip)}</p>
<p class="warn">Approve only if you started this sign-in yourself, just now, and the code matches your terminal. The device gets a key that can act as you on the team hub for ${Number(config.ssoKeyDays)} days.</p>
<form method="post" action="/auth/approve"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="csrf" value="${esc(csrf)}">
<button name="decision" value="approve">Approve</button><button name="decision" value="deny">Cancel</button></form>`
      );
    }
    if (path === '/auth/approve' && req.method === 'POST') {
      if (!sameOrigin(req)) return page(res, 403, 'Team hub sign-in', '<p>This form must be sent from the hub\'s own page.</p>');
      const body = await readBody(req);
      const c = confirms.get(String(body.id ?? ''));
      if (!c || !same(sha256(cookieOf(req)), c.cookie) || !same(body.csrf, c.csrf)) return page(res, 400, 'Team hub sign-in', '<p>This page has expired. Start again in your terminal.</p>');
      confirms.delete(String(body.id));
      const f = flows.get(c.hash);
      if (!f || f.status !== 'pending' || f.expires < now()) return page(res, 400, 'Team hub sign-in', '<p>This sign-in has expired. Start again in your terminal.</p>');
      if (body.decision !== 'approve') {
        f.status = 'denied';
        audit(db, c.member, 'sso.denied', null, { label: f.label });
        return page(res, 200, 'Sign-in cancelled', '<p>Nothing was given to the device. You can close this page.</p>', { 'set-cookie': clearCookie });
      }
      f.status = 'approved';
      f.member = c.member;
      audit(db, c.member, 'sso.signed_in', null, { label: f.label });
      return page(res, 200, 'Signed in', `<p>Done. Go back to your terminal; <b>${esc(f.label)}</b> now has its key. You can close this page.</p>`, {
        'set-cookie': clearCookie,
      });
    }
    return json(res, 404, { error: 'not found' });
  }

  return { handle, handleAdmin, close: () => clearInterval(sweep) };
}
