// Approval codes (a member's key alone cannot send an answer for them), the
// browser-only setup, offline alerts to the team chat, and HTTPS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { tmp, fakeIdp, hubWith, browser, continueLink, field } from './helpers.mjs';
import { STEP_MS, codeAt } from '../src/totp.mjs';
import { CODE_MAX_FAILS, CODE_MAX_TOTAL } from '../src/gate.mjs';
import { alertBody } from '../src/alerts.mjs';

const step = () => Math.floor(Date.now() / STEP_MS);

async function formClient(h, who, script) {
  const forms = [];
  const client = new Client(
    { name: `t-${who}`, version: '1' },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  client.setRequestHandler('elicitation/create', async (req) => {
    forms.push(req.params);
    return script.shift() ?? { action: 'cancel' };
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.hub.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${h.tokens[who]}` } } }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { call, forms, close: () => client.close() };
}

async function ask(h, from = 'bob', to = 'alice', topic = 'Postgres', question = 'Which image do I use?') {
  const a = await h.mcp(from);
  const r = await a.call('ask_teammate', { to, topic, question });
  await a.close();
  return r.structuredContent.request_id;
}
async function accepted(h, from = 'bob', to = 'alice') {
  const id = await ask(h, from, to);
  const st = await h.api(to, 'POST', `/requests/${id}/review/start`, {});
  assert.equal((await h.api(to, 'POST', `/requests/${id}/review/finish`, { state: st.body.state, decision: 'accept' })).status, 200);
  return id;
}

// alice sets up her code in a browser, after the company sign-in. Answers the key.
async function enrol(h) {
  const b = browser(h.config.publicUrl);
  const intro = await b(`${h.hub.url}/auth/code`);
  assert.equal(intro.status, 200);
  const login = await b(`${h.hub.url}${continueLink(intro.text)}`);
  assert.equal(login.status, 302);
  const atIdp = await b(login.location);
  const page = await b(atIdp.location);
  assert.equal(page.status, 200, page.text);
  const secret = /<p class="code">([A-Z2-7 ]+)<\/p>/.exec(page.text)[1].replace(/ /g, '');
  const form = { id: field(page.text, 'id'), csrf: field(page.text, 'csrf') };
  const wrong = await b(`${h.hub.url}/auth/code/confirm`, { form: { ...form, code: '000000' === codeAt(secret, step()) ? '111111' : '000000' } });
  assert.equal(wrong.status, 400);
  const ok = await b(`${h.hub.url}/auth/code/confirm`, { form: { ...form, code: codeAt(secret, step()) } });
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.text, /Approval code is on/);
  return secret;
}

test('without a code set up nothing changes; with one, sending needs a fresh code and a wrong one uses nothing up', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  try {
    // Before: a key alone sends, as in 0.7.
    const id0 = await accepted(h);
    const s0 = await h.api('alice', 'POST', `/requests/${id0}/answer/start`, { draft: 'Use 16.4.' });
    assert.equal(s0.body.needsCode, false);
    assert.equal((await h.api('alice', 'POST', `/requests/${id0}/answer/finish`, { state: s0.body.state, decision: 'send' })).body.outcome, 'answered');

    const secret = await enrol(h);
    assert.ok(h.db.prepare("SELECT 1 FROM audit WHERE action = 'approval_code.set' AND actor = 'alice'").get());
    const id = await accepted(h);
    const s = await h.api('alice', 'POST', `/requests/${id}/answer/start`, { draft: 'Use 16.4.' });
    assert.equal(s.body.needsCode, true);
    const finish = (body) => h.api('alice', 'POST', `/requests/${id}/answer/finish`, { state: s.body.state, decision: 'send', ...body });
    let r = await finish({});
    assert.equal(r.status, 409);
    assert.equal(r.body.reason, 'code_required');
    r = await finish({ code: codeAt(secret, step() - 5) });
    assert.equal(r.body.reason, 'code_wrong');
    // The same approval still works with the right code: nothing was used up.
    const code = codeAt(secret, step() + 1);
    r = await finish({ code });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'answered');
    // A code works once.
    const id2 = await accepted(h);
    const s2 = await h.api('alice', 'POST', `/requests/${id2}/answer/start`, { draft: 'Again.' });
    r = await h.api('alice', 'POST', `/requests/${id2}/answer/finish`, { state: s2.body.state, decision: 'send', code });
    assert.equal(r.body.reason, 'code_wrong');
    // Declining with a reason sends words too; declining without one does not need a code.
    r = await h.api('alice', 'POST', `/requests/${id2}/answer/finish`, { state: s2.body.state, decision: 'decline', reason: 'Not mine' });
    assert.equal(r.body.reason, 'code_required');
    const id3 = await ask(h);
    const rv = await h.api('alice', 'POST', `/requests/${id3}/review/start`, {});
    assert.equal(rv.body.needsCode, true);
    r = await h.api('alice', 'POST', `/requests/${id3}/review/finish`, { state: rv.body.state, decision: 'decline', reason: 'busy' });
    assert.equal(r.body.reason, 'code_required');
    r = await h.api('alice', 'POST', `/requests/${id3}/review/finish`, { state: rv.body.state, decision: 'decline' });
    assert.equal(r.body.outcome, 'declined');
    // Accepting a question sends nothing, so it needs no code.
    await accepted(h);
  } finally {
    h.close();
    await idp.close();
  }
});

test('wrong codes lock the member out for a while; the code is never set with a key', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  try {
    const secret = await enrol(h);
    const id = await accepted(h);
    const s = await h.api('alice', 'POST', `/requests/${id}/answer/start`, { draft: 'x' });
    for (let i = 0; i < CODE_MAX_FAILS; i++) {
      const bad = String((Number(codeAt(secret, step())) + 1 + i) % 1_000_000).padStart(6, '0');
      await h.api('alice', 'POST', `/requests/${id}/answer/finish`, { state: s.body.state, decision: 'send', code: bad });
    }
    let r = await h.api('alice', 'POST', `/requests/${id}/answer/finish`, { state: s.body.state, decision: 'send', code: codeAt(secret, step()) });
    assert.equal(r.body.reason, 'code_locked');
    // The lock is in the database (a restart does not lift it). After it, a
    // right code works and says how many wrong ones came first.
    h.db.prepare("UPDATE members SET totp_window = totp_window - 600000 WHERE handle = 'alice'").run();
    r = await h.api('alice', 'POST', `/requests/${id}/answer/finish`, { state: s.body.state, decision: 'send', code: codeAt(secret, step() + 1) });
    assert.equal(r.body.outcome, 'answered');
    assert.equal(r.body.codeFailures, CODE_MAX_FAILS);
    // Past the total cap the code is locked until it is set up again.
    h.db.prepare(`UPDATE members SET totp_fails = ${CODE_MAX_TOTAL} WHERE handle = 'alice'`).run();
    const id2 = await accepted(h);
    const s2 = await h.api('alice', 'POST', `/requests/${id2}/answer/start`, { draft: 'x' });
    r = await h.api('alice', 'POST', `/requests/${id2}/answer/finish`, { state: s2.body.state, decision: 'send', code: codeAt(secret, step() + 1) });
    assert.equal(r.body.reason, 'code_locked');
    assert.match(r.body.error, /someone may have your hub key/);
    // The setup pages take no bearer token, and a confirm without the browser's sign-in fails.
    const forged = await fetch(`${h.hub.url}/auth/code/confirm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.tokens.alice}`, 'content-type': 'application/x-www-form-urlencoded', origin: h.config.publicUrl },
      body: 'id=x&csrf=y&code=123456',
    });
    assert.equal(forged.status, 400);
  } finally {
    h.close();
    await idp.close();
  }
});

test('the code is set up only over https (or on the hub machine)', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { publicUrl: 'http://10.1.2.3:8787' });
  try {
    const r = await fetch(`${h.hub.url}/auth/code`);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /only over https/);
  } finally {
    h.close();
    await idp.close();
  }
});

test('HUB_CODE_SETUP_OVER_HTTP lets an office http hub set codes up', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp, { publicUrl: 'http://10.1.2.3:8787', codeSetupOverHttp: true });
  try {
    assert.equal((await fetch(`${h.hub.url}/auth/code`)).status, 200);
  } finally {
    h.close();
    await idp.close();
  }
});

test('HUB_REQUIRE_APPROVAL_CODE: a member without a code is told where to set one up', async () => {
  const h = await hubWith(null, { requireApprovalCode: true });
  try {
    const id = await accepted(h);
    const s = await h.api('alice', 'POST', `/requests/${id}/answer/start`, { draft: 'x' });
    assert.equal(s.body.needsCode, true);
    const r = await h.api('alice', 'POST', `/requests/${id}/answer/finish`, { state: s.body.state, decision: 'send', code: '123456' });
    assert.equal(r.body.reason, 'code_setup');
    assert.match(r.body.error, new RegExp(`${h.config.publicUrl}/auth/code`));
  } finally {
    h.close();
  }
});

test('the answer form asks for the code; without the right one nothing is sent', async () => {
  const idp = await fakeIdp();
  const h = await hubWith(idp);
  try {
    const secret = await enrol(h);
    const id = await accepted(h);
    const a = await formClient(h, 'alice', [
      { action: 'accept', content: { decision: 'send' } },
      { action: 'accept', content: { decision: 'send', code: codeAt(secret, step() + 1) } },
    ]);
    const no = await a.call('send_answer', { request_id: id, answer: 'Use 16.4.' });
    assert.ok(a.forms[0].requestedSchema.properties.code);
    assert.match(no.text, /6-digit code/);
    assert.equal(h.db.prepare('SELECT state FROM requests WHERE id = ?').get(id).state, 'accepted');
    const yes = await a.call('send_answer', { request_id: id, answer: 'Use 16.4.' });
    assert.match(yes.text, /Sent to bob/);
    await a.close();
  } finally {
    h.close();
    await idp.close();
  }
});

test('offline alert: once, after the delay, naming only the sender; not for a member who is online', async () => {
  const got = [];
  const chat = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    got.push(JSON.parse(body));
    res.writeHead(204).end();
  });
  await new Promise((r) => chat.listen(0, '127.0.0.1', r));
  const h = await hubWith(null, { alertWebhook: `http://127.0.0.1:${chat.address().port}/hook`, alertKind: 'discord', alertDelaySeconds: 0 });
  try {
    h.db.prepare("UPDATE members SET chat_id = '123456789012345678' WHERE handle = 'carol'").run();
    const id = await ask(h, 'bob', 'carol', 'secret project X', 'the body');
    assert.equal(await h.hub.alerts.sweep(), 1);
    assert.equal(got.length, 1);
    assert.equal(got[0].content, '<@123456789012345678> bob sent you a question on the team hub. Open Claude Code and run /hub to see it.');
    assert.deepEqual(got[0].allowed_mentions, { users: ['123456789012345678'] });
    assert.doesNotMatch(JSON.stringify(got), /secret project|the body/);
    assert.ok(h.db.prepare("SELECT 1 FROM audit WHERE action = 'alert.sent' AND request_id = ?").get(id));
    assert.equal(await h.hub.alerts.sweep(), 0); // once per question
    // alice is online (her session calls the hub): no alert.
    await h.api('alice', 'GET', '/inbox');
    await ask(h, 'bob', 'alice');
    assert.equal(await h.hub.alerts.sweep(), 0);
    assert.equal(got.length, 1);
    // alice leaves: the same question is alerted on a later sweep.
    h.db.prepare("UPDATE members SET last_seen = last_seen - 360000 WHERE handle = 'alice'").run();
    assert.equal(await h.hub.alerts.sweep(), 1);
    assert.match(got[1].content, /^alice: bob sent you a question/);
  } finally {
    h.close();
    await new Promise((r) => chat.close(r));
  }
});

test('alert bodies: no mention without a valid id, and no @everyone', () => {
  assert.deepEqual(alertBody('discord', { chatId: null, name: 'Carol', from: 'bob', count: 3 }), {
    content: 'Carol: bob sent you a question on the team hub and 2 more questions. Open Claude Code and run /hub to see it.',
    allowed_mentions: { parse: [] },
  });
  assert.match(alertBody('slack', { chatId: 'U0123ABC', name: 'Carol', from: 'bob', count: 1 }).text, /^<@U0123ABC> bob sent you/);
  assert.match(alertBody('discord', { chatId: '@everyone', name: 'Carol', from: 'bob', count: 1 }).content, /^Carol: /);
});

test('HTTPS: the hub serves TLS with the given certificate, and plain http only on the move-over port', async () => {
  const dir = tmp();
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const httpPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const h = await hubWith(null, { tlsCert: cert, tlsKey: key, httpPort, caCert: cert });
  try {
    assert.match(h.hub.url, /^https:/);
    const body = await new Promise((resolve, reject) =>
      httpsRequest(`${h.hub.url}/healthz`, { rejectUnauthorized: false }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c)).on('end', () => resolve(b));
      })
        .on('error', reject)
        .end()
    );
    assert.equal(body, '{"ok":true}');
    assert.equal((await fetch(`${h.hub.plainUrl}/healthz`)).status, 200);
    // The CA certificate is served for members to fetch (here: the cert itself stands in).
    assert.match(await (await fetch(`${h.hub.plainUrl}/ca.pem`)).text(), /BEGIN CERTIFICATE/);
  } finally {
    h.close();
  }
});
