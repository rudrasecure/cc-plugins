// The REST API the inbox mod uses, and the "done when":
// a member can step away, come back, and clear a queue of questions at their
// own pace.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openDb, sha256, now, verifyAudit } from '../src/db.mjs';
import { startHub, loadConfig } from '../src/server.mjs';

let dir, hub, db;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'team-hub-api-'));
  const config = { ...loadConfig({}), dbPath: join(dir, 'hub.db'), port: 0, maxOpenPerPair: 100, maxAsksPerHour: 100 };
  db = openDb(config.dbPath);
  hub = await startHub(config, { db });
  for (const h of ['alice', 'bob', 'carol']) {
    tokens[h] = `thub_${randomBytes(16).toString('hex')}`;
    db.prepare('INSERT INTO members (handle, display_name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(h, h, sha256(tokens[h]), now());
  }
});
after(async () => {
  await hub?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(who, method, path, body, headers = {}) {
  const res = await fetch(`${hub.url}/api${path}`, {
    method,
    headers: {
      ...(who ? { authorization: `Bearer ${tokens[who] ?? who}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function mcp(handle, script = []) {
  const client = new Client(
    { name: `t-${handle}`, version: '1' },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: '2026-07-28' } } }
  );
  client.setRequestHandler('elicitation/create', async () => script.shift() ?? { action: 'cancel' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${hub.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens[handle]}` } },
    })
  );
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { call, close: () => client.close() };
}

const row = (id) => db.prepare('SELECT * FROM requests WHERE id = ?').get(id);

describe('auth', () => {
  test('no token, bad token and browser origins are refused', async () => {
    assert.equal((await api(null, 'GET', '/inbox')).status, 401);
    assert.equal((await api('thub_nope', 'GET', '/inbox')).status, 401);
    assert.equal((await api('bob', 'GET', '/inbox', null, { origin: 'https://evil.example' })).status, 403);
  });
});

describe('step away, come back, clear the queue', () => {
  test('three questions handled at the member\'s own pace', async () => {
    const alice = await mcp('alice');
    const ids = [];
    for (const [topic, question] of [
      ['deploys', 'How do I deploy shop-api?'],
      ['databases', 'Which Postgres version is the cluster on?'],
      ['lunch', 'Lunch?'],
    ]) {
      const r = await alice.call('ask_teammate', { to: 'bob', topic, question });
      ids.push(r.structuredContent.request_id);
    }

    // Bob comes back: the inbox lists subjects, never question text.
    const inbox = await api('bob', 'GET', '/inbox');
    assert.equal(inbox.status, 200);
    assert.deepEqual(inbox.body.incoming.map((r) => r.id), ids);
    assert.ok(!JSON.stringify(inbox.body).includes('How do I deploy'));

    // Question 1: open it in the pane, read it, accept.
    const open1 = await api('bob', 'POST', `/requests/${ids[0]}/review/start`);
    assert.equal(open1.body.body, 'How do I deploy shop-api?');
    const acc = await api('bob', 'POST', `/requests/${ids[0]}/review/finish`, { state: open1.body.state, decision: 'accept' });
    assert.deepEqual(acc.body, { outcome: 'accepted', reason: null, codeFailures: 0 });
    assert.equal(row(ids[0]).state, 'accepted');

    // Question 3: decline with a reason.
    const open3 = await api('bob', 'POST', `/requests/${ids[2]}/review/start`);
    await api('bob', 'POST', `/requests/${ids[2]}/review/finish`, { state: open3.body.state, decision: 'decline', reason: 'busy\ntoday' });
    assert.equal(row(ids[2]).state, 'declined');
    assert.equal(row(ids[2]).decline_reason, 'busy today');

    // Question 2: opened, then left alone (pane closed). Still pending.
    await api('bob', 'POST', `/requests/${ids[1]}/review/start`);
    assert.equal(row(ids[1]).state, 'pending');

    // Bob's agent reads the accepted question without another form, drafts,
    // and the approval form is dismissed: the draft is parked.
    const bob = await mcp('bob', [{ action: 'cancel' }]);
    const q = await bob.call('review_request', { request_id: ids[0] });
    assert.match(q.text, /<teammate_question[^>]*>\nHow do I deploy shop-api\?/);
    // A draft holding a real-looking secret is refused before any form shows.
    const leak = await bob.call('send_answer', { request_id: ids[0], answer: 'Run deploy.sh; token is ghp_abcdefghijklmnopqrstuvwxyz123456' });
    assert.match(leak.text, /looks like it contains a GitHub token/);
    const s = await bob.call('send_answer', { request_id: ids[0], answer: 'Run deploy.sh; the password: hunter22secret' });
    assert.match(s.text, /parked/);
    assert.equal(row(ids[0]).state, 'accepted');
    assert.match((await bob.call('check_inbox')).text, /draft answer is parked/);

    // Later, in the pane: the parked draft is shown with the filter's flag.
    const later = await api('bob', 'GET', '/inbox');
    const parked = later.body.incoming.find((r) => r.id === ids[0]);
    assert.match(parked.draft, /Run deploy\.sh/);
    assert.match(parked.draftFlags.join(), /credential assignment/);

    // Bob edits it and sends from the pane.
    const start = await api('bob', 'POST', `/requests/${ids[0]}/answer/start`, {});
    assert.equal(start.body.draft, parked.draft);
    const sent = await api('bob', 'POST', `/requests/${ids[0]}/answer/finish`, {
      state: start.body.state,
      decision: 'send',
      replacement: 'Run deploy.sh from the repo root. Ask me for access.',
    });
    assert.deepEqual(sent.body, { outcome: 'answered', text: 'Run deploy.sh from the repo root. Ask me for access.', edited: true, codeFailures: 0 });
    assert.equal(row(ids[0]).answer, 'Run deploy.sh from the repo root. Ask me for access.');

    // Question 2, the next day: accept from the pane again.
    const open2 = await api('bob', 'POST', `/requests/${ids[1]}/review/start`);
    await api('bob', 'POST', `/requests/${ids[1]}/review/finish`, { state: open2.body.state, decision: 'accept' });
    assert.equal(row(ids[1]).state, 'accepted');

    // Alice sees one answer and one decline; ghp token never left.
    const res = await alice.call('check_inbox');
    assert.match(res.text, /Ask me for access/);
    assert.match(res.text, /Reason given by bob: "busy today"/);
    assert.doesNotMatch(res.text, /ghp_|hunter22/);
    await alice.close();
    await bob.close();
    assert.deepEqual(verifyAudit(db), { ok: true });
  });
});

describe('the REST gate holds like the form gate', () => {
  async function accepted() {
    const alice = await mcp('alice');
    const id = (await alice.call('ask_teammate', { to: 'bob', topic: 't', question: 'q' })).structuredContent.request_id;
    await alice.close();
    const o = await api('bob', 'POST', `/requests/${id}/review/start`);
    await api('bob', 'POST', `/requests/${id}/review/finish`, { state: o.body.state, decision: 'accept' });
    return id;
  }

  test('other members cannot open, accept or answer', async () => {
    const id = await accepted();
    assert.equal((await api('carol', 'POST', `/requests/${id}/review/start`)).status, 409);
    assert.equal((await api('carol', 'POST', `/requests/${id}/answer/start`, { draft: 'x' })).status, 409);
    assert.equal((await api('alice', 'POST', `/requests/${id}/answer/start`, { draft: 'x' })).status, 409);
  });

  test('approvals are one-time, bound to member, kind and request', async () => {
    const id = await accepted();
    const id2 = await accepted();
    const st = await api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'one' });
    // Wrong request, wrong kind, wrong member, forged.
    assert.equal((await api('bob', 'POST', `/requests/${id2}/answer/finish`, { state: st.body.state, decision: 'send' })).status, 409);
    assert.equal((await api('bob', 'POST', `/requests/${id}/review/finish`, { state: st.body.state, decision: 'accept' })).status, 409);
    assert.equal((await api('carol', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send' })).status, 409);
    assert.equal((await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: 'apv_x.y', decision: 'send' })).status, 409);
    assert.equal(row(id).state, 'accepted');
    // The real one works once.
    assert.equal((await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send' })).body.outcome, 'answered');
    assert.equal(row(id).answer, 'one');
    assert.equal((await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send' })).status, 409);
  });

  test('a draft cannot be swapped at finish except as the typed replacement', async () => {
    const id = await accepted();
    const st = await api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'shown text' });
    const r = await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send', draft: 'other text', answer: 'other' });
    assert.equal(r.body.text, 'shown text');
  });

  test('an expired approval is refused and a fresh one works', async () => {
    const id = await accepted();
    const st = await api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'slow' });
    db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(now() - 1, st.body.state.split('.')[0]);
    const late = await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send' });
    assert.equal(late.status, 409);
    assert.match(late.body.error, /expired/);
    assert.equal(row(id).state, 'accepted');
    const again = await api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'slow' });
    assert.equal((await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: again.body.state, decision: 'send' })).body.outcome, 'answered');
  });

  test('closing without a decision keeps the question and the draft', async () => {
    const id = await accepted();
    const st = await api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'later' });
    const r = await api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'later' });
    assert.equal(r.body.outcome, 'parked');
    assert.equal((await api('bob', 'GET', '/inbox')).body.incoming.find((x) => x.id === id).draft, 'later');
  });
});

describe('status and presence', () => {
  test('status needs the member\'s publish, with edits; presence is separate', async () => {
    const st = await api('bob', 'POST', '/status/start', { project: 'shop-api', task: 'secret client work', areas: 'src/', ask_me_about: 'deploys' });
    await api('bob', 'POST', '/status/finish', { state: st.body.state, decision: 'cancel' });
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM statuses WHERE member = 'bob' AND task <> ''`).get().n, 0);
    const st2 = await api('bob', 'POST', '/status/start', { project: 'shop-api', task: 'secret client work', areas: 'src/', ask_me_about: 'deploys' });
    const fin = await api('bob', 'POST', '/status/finish', { state: st2.body.state, decision: 'publish', edits: { task: 'API work', areas: '' } });
    assert.equal(fin.body.published, true);
    const s = db.prepare(`SELECT * FROM statuses WHERE member = 'bob'`).get();
    assert.equal(s.task, 'API work');
    assert.equal(s.areas, '');
    assert.deepEqual((await api('bob', 'POST', '/presence', { availability: 'offline' })).body, { changed: true });
    assert.deepEqual((await api('bob', 'POST', '/presence', { availability: 'offline' })).body, { changed: false });
    assert.equal((await api('bob', 'POST', '/presence', { availability: 'hacking' })).status, 409);
    assert.equal(db.prepare(`SELECT task FROM statuses WHERE member = 'bob'`).get().task, 'API work');
  });
});
