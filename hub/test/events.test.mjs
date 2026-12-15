// The instant-delivery feed. GET /api/events long-polls and says
// only whether something happened for the member, never what or from whom.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openDb, sha256, now } from '../src/db.mjs';
import { startHub, loadConfig } from '../src/server.mjs';

const dirs = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'team-hub-p2-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function hubWith(over = {}) {
  const dir = tmp();
  const config = { ...loadConfig({}), dbPath: join(dir, 'hub.db'), port: 0, maxOpenPerPair: 100, maxAsksPerHour: 100, ...over };
  const db = openDb(config.dbPath);
  const hub = await startHub(config, { db });
  const tokens = {};
  for (const h of ['alice', 'bob', 'carol']) {
    tokens[h] = `thub_${randomBytes(16).toString('hex')}`;
    db.prepare('INSERT INTO members (handle, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(h, h, sha256(tokens[h]), now());
  }
  const api = async (who, method, path, body) => {
    const res = await fetch(`${hub.url}/api${path}`, {
      method,
      headers: {
        ...(who ? { authorization: `Bearer ${tokens[who] ?? who}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const mcp = async (who) => {
    const client = new Client({ name: `t-${who}`, version: '1' }, { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${hub.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[who] ?? who}` } } })
    );
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { ...r, text: r.content.map((c) => c.text).join('\n') };
    };
    return { call, close: () => client.close() };
  };
  const ask = async (from, to, topic, question) => {
    const c = await mcp(from);
    const r = await c.call('ask_teammate', { to, topic, question });
    await c.close();
    return r.structuredContent?.request_id ?? r.text;
  };
  const accept = async (who, id) => {
    const o = await api(who, 'POST', `/requests/${id}/review/start`);
    return api(who, 'POST', `/requests/${id}/review/finish`, { state: o.body.state, decision: 'accept' });
  };
  const row = (id) => db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
  return { hub, db, tokens, api, mcp, ask, accept, row, close: () => hub.close() };
}

describe('event feed', () => {
  let h;
  before(async () => (h = await hubWith()));
  after(() => h.close());

  test('no cursor starts from now and says nothing changed', async () => {
    await h.ask('alice', 'bob', 'old', 'An older question');
    const r = await h.api('bob', 'GET', '/events');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['changed', 'cursor']);
    assert.equal(r.body.changed, false);
  });

  test('a waiting poll wakes within moments of a question, and carries no detail', async () => {
    const { body: start } = await h.api('bob', 'GET', '/events');
    const t0 = Date.now();
    const wait = h.api('bob', 'GET', `/events?cursor=${start.cursor}&wait=20`);
    await new Promise((r) => setTimeout(r, 200));
    await h.ask('alice', 'bob', 'Secret plan', 'What is the WIDGET-CODENAME?');
    const r = await wait;
    assert.equal(r.body.changed, true);
    assert.ok(Date.now() - t0 < 3000, 'woke quickly');
    assert.ok(r.body.cursor > start.cursor);
    const raw = JSON.stringify(r.body);
    for (const leak of ['alice', 'Secret', 'WIDGET', 'req_']) assert.ok(!raw.includes(leak), `no ${leak} in the feed`);
  });

  test("someone else's question does not wake you", async () => {
    const { body: start } = await h.api('carol', 'GET', '/events');
    const wait = h.api('carol', 'GET', `/events?cursor=${start.cursor}&wait=1`);
    await h.ask('alice', 'bob', 'not for carol', 'Hi bob');
    const r = await wait;
    assert.equal(r.body.changed, false);
    assert.equal(r.body.cursor, start.cursor);
  });

  test('a result on a question you sent wakes the sender', async () => {
    const id = await h.ask('alice', 'bob', 'deploy', 'How do I deploy?');
    const { body: start } = await h.api('alice', 'GET', '/events');
    const wait = h.api('alice', 'GET', `/events?cursor=${start.cursor}&wait=20`);
    const o = await h.api('bob', 'POST', `/requests/${id}/review/start`);
    await h.api('bob', 'POST', `/requests/${id}/review/finish`, { state: o.body.state, decision: 'decline' });
    assert.equal((await wait).body.changed, true);
  });

  test('a missed change is reported at once on the next poll', async () => {
    const { body: start } = await h.api('bob', 'GET', '/events');
    await h.ask('carol', 'bob', 'while away', 'Ping');
    const r = await h.api('bob', 'GET', `/events?cursor=${start.cursor}&wait=20`);
    assert.equal(r.body.changed, true);
  });

  test('bad and future cursors reset to now; wait is capped; only GET', async () => {
    const r = await h.api('bob', 'GET', '/events?cursor=999999999&wait=1');
    assert.equal(r.body.changed, false);
    assert.ok(r.body.cursor < 999999999);
    assert.equal((await h.api('bob', 'GET', '/events?cursor=abc')).body.changed, false);
    assert.equal((await h.api('bob', 'POST', '/events', {})).status, 405);
    assert.equal((await h.api(null, 'GET', '/events')).status, 401);
  });

  test('too many open polls per member are refused', async () => {
    const { body: start } = await h.api('carol', 'GET', '/events');
    const ac = new AbortController();
    const open = Array.from({ length: 8 }, () =>
      fetch(`${h.hub.url}/api/events?cursor=${start.cursor}&wait=30`, { headers: { authorization: `Bearer ${h.tokens.carol}` }, signal: ac.signal }).catch(() => {})
    );
    await new Promise((r) => setTimeout(r, 300));
    const r = await h.api('carol', 'GET', `/events?cursor=${start.cursor}&wait=30`);
    assert.equal(r.status, 429);
    ac.abort();
    await Promise.all(open);
  });
});

test('closing the hub ends waiting polls', async () => {
  const h = await hubWith();
  const { body: start } = await h.api('bob', 'GET', '/events');
  const wait = h.api('bob', 'GET', `/events?cursor=${start.cursor}&wait=50`).catch(() => ({ body: { changed: false } }));
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  await h.close();
  await wait;
  assert.ok(Date.now() - t0 < 5000);
});

// The plugin's stdio channel server (plugins/team-hub/scripts/hub-channel).
const CHANNEL = fileURLToPath(new URL('../../plugins/team-hub/scripts/hub-channel', import.meta.url));
function startChannel(env) {
  const p = spawn('sh', [CHANNEL], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [];
  let buf = '';
  const waiting = [];
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      lines.push(m);
      for (const w of [...waiting]) if (w.test(m)) (waiting.splice(waiting.indexOf(w), 1), w.resolve(m));
    }
  });
  const next = (test, ms = 8000) =>
    new Promise((resolve, reject) => {
      const hit = lines.find(test);
      if (hit) return resolve(hit);
      waiting.push({ test, resolve });
      setTimeout(() => reject(new Error('timed out')), ms);
    });
  const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
  return { p, lines, next, send, stop: () => (p.stdin.end(), p.kill()) };
}

describe('channel server', () => {
  let h;
  before(async () => (h = await hubWith()));
  after(() => h.close());

  test('declares only claude/channel, on the 2025 handshake, and wakes with no detail', async () => {
    const home = tmp();
    const ch = startChannel({ HOME: home, TEAM_HUB_URL: h.hub.url, TEAM_HUB_TOKEN: h.tokens.bob });
    try {
      ch.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      const init = await ch.next((m) => m.id === 1);
      assert.equal(init.result.protocolVersion, '2025-06-18');
      assert.deepEqual(init.result.capabilities, { experimental: { 'claude/channel': {} } });
      ch.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      ch.send({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
      assert.deepEqual((await ch.next((m) => m.id === 'p1')).result, {});
      ch.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal((await ch.next((m) => m.id === 2)).error.code, -32601);
      await new Promise((r) => setTimeout(r, 700)); // the first poll sets the cursor
      const t0 = Date.now();
      await h.ask('alice', 'bob', 'Codename', 'What is PROJECT-ZEBRA?');
      const ev = await ch.next((m) => m.method === 'notifications/claude/channel');
      assert.ok(Date.now() - t0 < 3000, 'arrived within seconds');
      const raw = JSON.stringify(ev);
      for (const leak of ['alice', 'Codename', 'ZEBRA', 'req_']) assert.ok(!raw.includes(leak), `no ${leak} in the event`);
      assert.equal(ev.params.meta, undefined);
    } finally {
      ch.stop();
    }
  });

  test('prefers an access token swapped from the key file', async () => {
    const home = tmp();
    mkdirSync(join(home, '.config/team-hub'), { recursive: true });
    writeFileSync(join(home, '.config/team-hub/key'), h.tokens.carol + '\n', { mode: 0o600 });
    const before = h.db.prepare(`SELECT COUNT(*) AS n FROM audit WHERE action='token.issued' AND actor='carol'`).get().n;
    const ch = startChannel({ HOME: home, TEAM_HUB_URL: h.hub.url, TEAM_HUB_TOKEN: 'thub_wrong' });
    try {
      ch.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await ch.next((m) => m.id === 1);
      await new Promise((r) => setTimeout(r, 900));
      await h.ask('alice', 'carol', 'hi', 'Hello carol');
      await ch.next((m) => m.method === 'notifications/claude/channel');
      const after = h.db.prepare(`SELECT COUNT(*) AS n FROM audit WHERE action='token.issued' AND actor='carol'`).get().n;
      assert.ok(after > before);
    } finally {
      ch.stop();
    }
  });

  test('exits when the session closes its stdin', async () => {
    const ch = startChannel({ HOME: tmp(), TEAM_HUB_URL: h.hub.url, TEAM_HUB_TOKEN: h.tokens.bob });
    ch.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await ch.next((m) => m.id === 1);
    const exited = new Promise((r) => ch.p.on('exit', r));
    ch.p.stdin.end();
    await exited;
  });
});
