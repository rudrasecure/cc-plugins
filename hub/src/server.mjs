// Team hub HTTP service. Serves MCP (both the 2026-07-28 and 2025 protocol
// eras) at /mcp, authenticated by a per-member bearer token.
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport, createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import { auditHead, changedSince, getSecret, memberByToken, onAudit, openDb, purge } from './db.mjs';
import { buildServer } from './tools.mjs';
import { handleApi } from './api.mjs';
import { clientIp, makeSso } from './sso.mjs';
import { makeAlerts, makeSeen } from './alerts.mjs';

export function loadConfig(env = process.env) {
  return {
    dbPath: env.HUB_DB ?? './team-hub.db',
    host: env.HUB_HOST ?? '127.0.0.1',
    port: Number(env.HUB_PORT ?? 8787),
    requestTtlMs: Number(env.HUB_REQUEST_TTL_HOURS ?? 24) * 3600_000,
    maxAsksPerHour: Number(env.HUB_MAX_ASKS_PER_HOUR ?? 20),
    maxOpenPerPair: Number(env.HUB_MAX_OPEN_PER_PAIR ?? 5),
    maxApprovalsPerHour: Number(env.HUB_MAX_APPROVALS_PER_HOUR ?? 120),
    maxRequestsPerMinute: Number(env.HUB_MAX_REQUESTS_PER_MINUTE ?? 240),
    maxAuthFailuresPer10Min: Number(env.HUB_MAX_AUTH_FAILURES ?? 20),
    // Short-lived tokens: POST /api/token swaps the member's long-lived key
    // for an access token. With HUB_REQUIRE_ACCESS_TOKENS=1 the long-lived
    // key is accepted only there, so the key can stay where agents can't read it.
    accessTtlMs: Number(env.HUB_ACCESS_TOKEN_MINUTES ?? 60) * 60_000,
    requireAccessTokens: ['1', 'true', 'yes'].includes(String(env.HUB_REQUIRE_ACCESS_TOKENS ?? '').toLowerCase()),
    bodyRetentionDays: Number(env.HUB_BODY_RETENTION_DAYS ?? 30),
    statusRetentionDays: Number(env.HUB_STATUS_RETENTION_DAYS ?? 30),
    // Who-can-ask-whom. 'everyone' (default) or 'team' (only
    // members who share a project team; see admin.mjs team).
    askScope: env.HUB_ASK_SCOPE === 'team' ? 'team' : 'everyone',
    // Sign-in with company SSO (OpenID Connect), see src/sso.mjs.
    publicUrl: env.HUB_PUBLIC_URL ?? '',
    ssoIssuer: env.HUB_SSO_ISSUER ?? '',
    ssoClientId: env.HUB_SSO_CLIENT_ID ?? '',
    ssoClientSecret: env.HUB_SSO_CLIENT_SECRET ?? '',
    ssoEmailClaim: env.HUB_SSO_EMAIL_CLAIM ?? 'email',
    ssoAllowedDomains: (env.HUB_SSO_ALLOWED_DOMAINS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    ssoKeyDays: Number(env.HUB_SSO_KEY_DAYS ?? 30),
    // With HUB_SSO_ONLY=1 the admin-issued keys stop working: members sign in.
    ssoOnly: ['1', 'true', 'yes'].includes(String(env.HUB_SSO_ONLY ?? '').toLowerCase()),
    // Behind a TLS proxy: take the client address from X-Forwarded-For, for
    // the per-address limits. Only with a proxy that sets that header itself.
    trustProxy: ['1', 'true', 'yes'].includes(String(env.HUB_TRUST_PROXY ?? '').toLowerCase()),
    // Approval codes for everyone: sending an answer or a decline reason
    // needs a code from the member's authenticator app (src/totp.mjs). Off:
    // only members who set one up need it.
    // Let members set up approval codes over plain http (the setup page
    // shows the secret). Off: only over https or on the hub's own machine.
    codeSetupOverHttp: ['1', 'true', 'yes'].includes(String(env.HUB_CODE_SETUP_OVER_HTTP ?? '').toLowerCase()),
    requireApprovalCode: ['1', 'true', 'yes'].includes(String(env.HUB_REQUIRE_APPROVAL_CODE ?? '').toLowerCase()),
    // HTTPS: the certificate chain and key files (PEM). The hub then serves
    // https on HUB_PORT, and reloads the files when they change (renewals).
    // HUB_HTTP_PORT also keeps plain http on that port, for a move-over only.
    tlsCert: env.HUB_TLS_CERT ?? '',
    tlsKey: env.HUB_TLS_KEY ?? '',
    httpPort: env.HUB_HTTP_PORT ? Number(env.HUB_HTTP_PORT) : null,
    // A private CA's certificate (PEM), served at /ca.pem so members can
    // fetch it and check its fingerprint before they trust it.
    caCert: env.HUB_CA_CERT ?? '',
    // Offline alerts to the team chat, see src/alerts.mjs.
    alertWebhook: env.HUB_ALERT_WEBHOOK ?? '',
    alertKind: (env.HUB_ALERT_KIND ?? 'generic').toLowerCase(),
    alertDelaySeconds: Number(env.HUB_ALERT_DELAY_SECONDS ?? 60),
    alertOfflineMinutes: Number(env.HUB_ALERT_OFFLINE_MINUTES ?? 5),
    // Members (by handle) who may open the admin page at /admin,
    // after signing in with SSO in a browser.
    admins: (env.HUB_ADMINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    denyTerms: (env.HUB_DENY_TERMS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowedHosts: (env.HUB_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
}

const json = (res, status, body, extra = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(JSON.stringify(body));
};

export async function startHub(config = loadConfig(), { db = openDb(config.dbPath), fetchImpl } = {}) {
  const secret = getSecret(db);
  const sso = makeSso({ db, config, fetchImpl });
  const alerts = makeAlerts({ db, config, fetchImpl });
  const seen = makeSeen(db);

  // 2026-07-28 traffic: per-request instances; approval forms ride
  // input_required results and come back on the retried call.
  const handler = createMcpHandler(
    (ctx) => {
      const member = ctx.authInfo?.extra?.member;
      if (!member) throw new Error('unauthenticated');
      return buildServer({ db, secret, member, config });
    },
    { legacy: 'reject', onerror: (e) => console.error('[team-hub]', e?.message ?? e) }
  );

  // 2025-era traffic: stateless serving cannot send the server-to-client
  // elicitation request, so older clients get a session. The SDK's legacy
  // shim turns each input_required return into a real elicitation request on
  // that session. A session is bound to the member who opened it.
  const sessions = new Map();
  const SESSION_IDLE_MS = 60 * 60 * 1000;
  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.lastUsed < cutoff) {
        sessions.delete(id);
        s.transport.close().catch(() => {});
      }
    }
  }, 60_000);
  sweep.unref();

  // Retention runs at start and every hour.
  const runPurge = () => {
    try {
      purge(db, { bodyDays: config.bodyRetentionDays, statusDays: config.statusRetentionDays });
    } catch (e) {
      console.error('[team-hub] purge failed:', e?.message ?? e);
    }
  };
  runPurge();
  const purgeTimer = setInterval(runPurge, 3600_000);
  purgeTimer.unref();

  // Rate limits, in memory: failed logins per client address, and requests
  // per member per minute.
  const failures = new Map(); // ip -> { n, since }
  const traffic = new Map(); // member -> { n, since }
  const over = (map, key, windowMs, max) => {
    const t = Date.now();
    let e = map.get(key);
    if (!e || t - e.since > windowMs) map.set(key, (e = { n: 0, since: t }));
    e.n += 1;
    return e.n > max;
  };
  const isBlocked = (ip) => {
    const e = failures.get(ip);
    return !!e && Date.now() - e.since <= 600_000 && e.n >= config.maxAuthFailuresPer10Min;
  };
  const limitSweep = setInterval(() => {
    const t = Date.now();
    for (const m of [failures, traffic]) for (const [k, e] of m) if (t - e.since > 600_000) m.delete(k);
  }, 60_000);
  limitSweep.unref();

  // Instant delivery: GET /api/events long-polls until something
  // happens for the member (a question to them, a result for them) or the
  // wait runs out. The answer is only { changed, cursor }: the member's own
  // client then reads its inbox with its own token, so the hub is the only
  // source of who asked what.
  const waiters = new Set(); // { member, cursor, done }
  const offAudit = onAudit(db, () => {
    // After the writing transaction has finished.
    setImmediate(() => {
      for (const w of waiters) if (changedSince(db, w.member, w.cursor)) w.done(true);
    });
  });
  const MAX_WAITERS_PER_MEMBER = 8;
  function events(url, member, res) {
    const head = auditHead(db);
    const raw = url.searchParams.get('cursor');
    // No cursor: start from now. A cursor from a reset database starts over.
    if (raw === null || !/^\d{1,15}$/.test(raw) || Number(raw) > head) return json(res, 200, { changed: false, cursor: head });
    const cursor = Number(raw);
    if (changedSince(db, member.handle, cursor)) return json(res, 200, { changed: true, cursor: head });
    const waitS = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), 55);
    if (!waitS) return json(res, 200, { changed: false, cursor });
    if ([...waiters].filter((w) => w.member === member.handle).length >= MAX_WAITERS_PER_MEMBER) {
      return json(res, 429, { error: 'too many open event streams' }, { 'retry-after': '30' });
    }
    const w = { member: member.handle, cursor };
    const timer = setTimeout(() => w.done(false), waitS * 1000);
    w.done = (changed) => {
      if (!waiters.delete(w)) return;
      clearTimeout(timer);
      if (!res.writableEnded) json(res, 200, { changed, cursor: changed ? auditHead(db) : cursor }, { 'cache-control': 'no-store' });
    };
    waiters.add(w);
    res.on('close', () => {
      waiters.delete(w);
      clearTimeout(timer);
    });
  }

  async function legacyFetch(request, member, authInfo) {
    const sid = request.headers.get('mcp-session-id');
    if (sid) {
      const s = sessions.get(sid);
      if (!s) return Response.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }, { status: 404 });
      if (s.member !== member.handle) return Response.json({ error: 'session belongs to another member' }, { status: 403 });
      s.lastUsed = Date.now();
      return s.transport.handleRequest(request, { authInfo });
    }
    if (request.method !== 'POST') return new Response('Method not allowed.', { status: 405 });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => sessions.set(id, { transport, member: member.handle, lastUsed: Date.now() }),
      onsessionclosed: (id) => sessions.delete(id),
    });
    const server = buildServer({ db, secret, member, config });
    await server.connect(transport);
    return transport.handleRequest(request, { authInfo });
  }

  const onRequest = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://hub.local');
      if (url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (url.pathname === '/ca.pem' && config.caCert) {
        res.writeHead(200, { 'content-type': 'application/x-pem-file', 'content-disposition': 'attachment; filename="team-hub-ca.pem"', 'cache-control': 'no-store' });
        return res.end(readFileSync(config.caCert));
      }
      const isApi = url.pathname.startsWith('/api/');
      const isAdminPage = url.pathname === '/admin' || url.pathname.startsWith('/admin/');
      if (url.pathname !== '/mcp' && !isApi && !isAdminPage && !url.pathname.startsWith('/auth/') && url.pathname !== '/auth') return json(res, 404, { error: 'not found' });

      // DNS-rebinding guard when the hub is reached through known names only.
      if (config.allowedHosts.length) {
        const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
        if (!config.allowedHosts.includes(host)) return json(res, 403, { error: 'host not allowed' });
      }
      // The SSO sign-in pages are for a browser: they do their own origin,
      // cookie and CSRF checks, and need no bearer token.
      if (url.pathname.startsWith('/auth/')) return await sso.handle(req, res, url);
      // The admin page: a browser with an admin's SSO cookie, never a bearer token.
      if (isAdminPage) return await sso.handleAdmin(req, res, url);
      if (req.headers.origin) return json(res, 403, { error: 'browser origins are not allowed' });

      // A valid token always gets through: many members share one address
      // behind a proxy, and one misconfigured client must not lock out the
      // rest. Bad tokens from an address are answered 429 once over the limit.
      const ip = clientIp(req, config);
      const auth = String(req.headers.authorization ?? '');
      const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      const member = memberByToken(db, token);
      if (member) seen(member.handle);
      if (!member) {
        if (isBlocked(ip)) return json(res, 429, { error: 'too many failed logins; wait 10 minutes' }, { 'retry-after': '600' });
        over(failures, ip, 600_000, Infinity);
        return json(res, 401, { error: 'unknown or missing member token' }, { 'www-authenticate': 'Bearer realm="team-hub"' });
      }
      if (over(traffic, member.handle, 60_000, config.maxRequestsPerMinute)) {
        return json(res, 429, { error: 'too many requests; slow down' }, { 'retry-after': '60' });
      }
      // The long-lived key only buys access tokens, when the hub requires them.
      const isTokenSwap = url.pathname === '/api/token';
      if (isTokenSwap && member.tokenKind !== 'key') return json(res, 403, { error: 'an access token cannot make another; use your key' });
      if (config.ssoOnly && member.keySource === 'admin') {
        return json(res, 401, { error: 'this hub wants an SSO sign-in: run /hub login (or scripts/hub-login)' }, { 'www-authenticate': 'Bearer realm="team-hub"' });
      }
      if (!isTokenSwap && config.requireAccessTokens && member.tokenKind === 'key') {
        return json(res, 401, { error: 'this hub wants a short-lived access token; swap your key at /api/token' }, { 'www-authenticate': 'Bearer realm="team-hub"' });
      }

      if (url.pathname === '/api/events') {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
        return events(url, member, res);
      }
      if (isApi) {
        const [status, body] = await handleApi(req, url, { db, secret, member, config });
        return json(res, status, body, { 'cache-control': 'no-store' });
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v != null) headers.set(k, v);
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(new URL(req.url, `http://${req.headers.host ?? 'hub.local'}`), {
        method: req.method,
        headers,
        body: hasBody ? Readable.toWeb(req) : undefined,
        duplex: hasBody ? 'half' : undefined,
      });
      const ac = new AbortController();
      res.on('close', () => ac.abort());

      const authInfo = { token: 'redacted', clientId: member.handle, scopes: [], extra: { member } };
      const legacy = request.headers.has('mcp-session-id') || (await isLegacyRequest(request));
      const response = legacy ? await legacyFetch(request, member, authInfo) : await handler.fetch(request, { authInfo });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      const reader = response.body.getReader();
      ac.signal.addEventListener('abort', () => reader.cancel().catch(() => {}));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch (e) {
      console.error('[team-hub] request failed:', e);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    }
  };

  // HTTPS when a certificate is set; renewed files are picked up within 10 minutes.
  const tls = !!(config.tlsCert && config.tlsKey);
  const readTls = () => ({ cert: readFileSync(config.tlsCert), key: readFileSync(config.tlsKey) });
  const mtimes = () => (tls ? `${statSync(config.tlsCert).mtimeMs}/${statSync(config.tlsKey).mtimeMs}` : '');
  const main = tls ? createTlsServer(readTls(), onRequest) : createServer(onRequest);
  let tlsSeen = mtimes();
  const tlsTimer = tls
    ? setInterval(() => {
        try {
          const m = mtimes();
          if (m === tlsSeen) return;
          main.setSecureContext(readTls());
          tlsSeen = m;
          console.log('[team-hub] TLS certificate reloaded');
        } catch (e) {
          console.error('[team-hub] TLS certificate reload failed:', e?.message ?? e);
        }
      }, 10 * 60_000)
    : null;
  tlsTimer?.unref();
  const plain = tls && config.httpPort ? createServer(onRequest) : null;
  const listen = (srv, port) => new Promise((r, reject) => srv.once('error', reject).listen(port, config.host, () => r(srv.address().port)));

  const port = await listen(main, config.port);
  const plainPort = plain ? await listen(plain, config.httpPort) : null;
  return {
    url: `${tls ? 'https' : 'http'}://${config.host}:${port}`,
    plainUrl: plainPort ? `http://${config.host}:${plainPort}` : null,
    db,
    alerts,
    close: async () => {
      clearInterval(sweep);
      clearInterval(purgeTimer);
      clearInterval(limitSweep);
      if (tlsTimer) clearInterval(tlsTimer);
      offAudit();
      sso.close();
      alerts.close();
      for (const w of [...waiters]) w.done(false);
      for (const s of sessions.values()) await s.transport.close().catch(() => {});
      sessions.clear();
      await handler.close();
      for (const srv of [main, plain].filter(Boolean)) {
        await new Promise((r) => srv.close(r));
        srv.closeAllConnections?.();
      }
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const hub = await startHub();
  console.log(`[team-hub] listening on ${hub.url}/mcp`);
}
