// Replies routed to the session that asked, consultations (a member gathers
// answers from teammates before answering), and the answer form's
// Accept / Reject with the member's own note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { hubWith } from './helpers.mjs';

// A client that plays a human answering forms from a script.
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
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${h.hub.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${h.tokens[who]}` } } })
  );
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { call, forms, close: () => client.close() };
}

const inboxAs = async (h, who, session) => {
  const res = await fetch(`${h.hub.url}/api/inbox`, {
    headers: { authorization: `Bearer ${h.tokens[who]}`, ...(session ? { 'x-team-hub-session': session } : {}) },
  });
  return res.json();
};

// alice asks bob; bob accepts over REST. Returns the request id.
async function acceptedQuestion(h, { from = 'alice', to = 'bob', session } = {}) {
  const a = await h.mcp(from);
  const r = await a.call('ask_teammate', { to, topic: 'Postgres', question: 'Which image do I use?', ...(session ? { from_session: session } : {}) });
  await a.close();
  const id = r.structuredContent.request_id;
  const st = await h.api(to, 'POST', `/requests/${id}/review/start`, {});
  await h.api(to, 'POST', `/requests/${id}/review/finish`, { state: st.body.state, decision: 'accept' });
  return id;
}

test('a question records the session that asked; the outgoing list says whether that session is running', async () => {
  const h = await hubWith(null);
  try {
    const id = await acceptedQuestion(h, { session: 'sess-alice-0001' });
    // Not seen yet: not live.
    let out = (await inboxAs(h, 'alice')).outgoing.find((o) => o.id === id);
    assert.equal(out.session, 'sess-alice-0001');
    assert.equal(out.sessionLive, false);
    // That session polls: now it is live, for every call of alice's.
    await inboxAs(h, 'alice', 'sess-alice-0001');
    out = (await inboxAs(h, 'alice', 'sess-alice-other')).outgoing.find((o) => o.id === id);
    assert.equal(out.sessionLive, true);
    assert.equal(typeof out.createdAt, 'number');
    // A session id in a bad shape is ignored, not stored.
    const a = await h.mcp('alice');
    const r = await a.call('ask_teammate', { to: 'carol', topic: 't', question: 'q?', from_session: 'bad id!' });
    await a.close();
    assert.equal(h.db.prepare('SELECT asker_session FROM requests WHERE id = ?').get(r.structuredContent.request_id).asker_session, null);
  } finally {
    h.close();
  }
});

test('consultations: only on a question you accepted, never the asker, never a chain; the reply says to consolidate', async () => {
  const h = await hubWith(null);
  try {
    const id = await acceptedQuestion(h);
    const b = await h.mcp('bob');
    // The asker is not consulted.
    assert.match((await b.call('ask_teammate', { to: 'alice', topic: 't', question: 'q?', for_request: id })).text, /do not consult the asker/);
    // Someone else's question, or one not accepted, cannot be consulted on.
    assert.match((await b.call('ask_teammate', { to: 'carol', topic: 't', question: 'q?', for_request: 'req_nope000' })).text, /No question req_nope000 to you/);
    const c = await b.call('ask_teammate', { to: 'carol', topic: 'Postgres', question: 'Which image do you use?', for_request: id, from_session: 'sess-bob-00001' });
    assert.match(c.text, new RegExp(`consultation for ${id}`));
    const cid = c.structuredContent.request_id;
    assert.equal(c.structuredContent.for_request, id);
    // carol sees it as a consultation, to answer directly.
    const st = await h.api('carol', 'POST', `/requests/${cid}/review/start`, {});
    await h.api('carol', 'POST', `/requests/${cid}/review/finish`, { state: st.body.state, decision: 'accept' });
    const cc = await h.mcp('carol');
    const q = await cc.call('review_request', { request_id: cid });
    assert.match(q.text, /It is a consultation: bob is gathering answers/);
    // No chain: carol cannot consult on a consultation.
    assert.match((await cc.call('ask_teammate', { to: 'alice', topic: 't', question: 'q?', for_request: cid })).text, /itself a consultation/);
    // carol answers; bob's session reads it with the consolidation hint.
    const ans = await h.api('carol', 'POST', `/requests/${cid}/answer/start`, { draft: 'The 16.4 image.' });
    await h.api('carol', 'POST', `/requests/${cid}/answer/finish`, { state: ans.body.state, decision: 'send' });
    const res = await h.api('bob', 'GET', `/requests/${cid}/result`);
    assert.equal(res.body.forRequest, id);
    assert.match(res.body.forModel, new RegExp(`your consultation for question ${id}; when the consultations are in, send one consolidated answer`));
    // The ordinary question tells the answering agent to consult first.
    const plain = await b.call('review_request', { request_id: id });
    assert.match(plain.text, new RegExp(`for_request "${id}"`));
    await b.close();
    await cc.close();
  } finally {
    h.close();
  }
});

test("the member's note goes below the answer, marked as theirs (REST)", async () => {
  const h = await hubWith(null);
  try {
    const id = await acceptedQuestion(h);
    const st = await h.api('bob', 'POST', `/requests/${id}/answer/start`, { draft: 'Use the 16.4 image.' });
    const fin = await h.api('bob', 'POST', `/requests/${id}/answer/finish`, { state: st.body.state, decision: 'send', note: 'Ping me if the rollback fails.' });
    assert.equal(fin.body.outcome, 'answered');
    assert.equal(h.db.prepare('SELECT answer FROM requests WHERE id = ?').get(id).answer, 'Use the 16.4 image.\n\nNote from bob:\nPing me if the rollback fails.');
    // Reject (any decision but send or decline) sends nothing and parks the draft.
    const id2 = await acceptedQuestion(h, { to: 'carol' });
    const s2 = await h.api('carol', 'POST', `/requests/${id2}/answer/start`, { draft: 'Draft.' });
    assert.equal((await h.api('carol', 'POST', `/requests/${id2}/answer/finish`, { state: s2.body.state, decision: 'reject' })).body.outcome, 'parked');
    assert.equal(h.db.prepare('SELECT state FROM requests WHERE id = ?').get(id2).state, 'accepted');
  } finally {
    h.close();
  }
});

test('the send_answer form offers Accept and Reject and takes a note', async () => {
  const h = await hubWith(null);
  try {
    const id = await acceptedQuestion(h);
    const b = await formClient(h, 'bob', [{ action: 'accept', content: { decision: 'send', note: 'Ask me about rollbacks.' } }]);
    const sent = await b.call('send_answer', { request_id: id, answer: 'Use the 16.4 image.' });
    const form = b.forms[0].requestedSchema.properties;
    assert.deepEqual(form.decision.oneOf.map((o) => o.title), ['Accept: send this answer (and my note)', 'Reject: send nothing now']);
    assert.ok(form.note && !form.replacement && !form.reason);
    assert.match(sent.text, /with a note from your human/);
    assert.match(h.db.prepare('SELECT answer FROM requests WHERE id = ?').get(id).answer, /Use the 16\.4 image\.\n\nNote from bob:\nAsk me about rollbacks\./);
    await b.close();
    // Reject: nothing sent, the draft parked, Claude told to ask what to change.
    const id2 = await acceptedQuestion(h);
    const b2 = await formClient(h, 'bob', [{ action: 'accept', content: { decision: 'reject' } }]);
    const rej = await b2.call('send_answer', { request_id: id2, answer: 'Draft two.' });
    assert.match(rej.text, /rejected this draft. Nothing was sent/);
    assert.equal(h.db.prepare('SELECT state FROM requests WHERE id = ?').get(id2).state, 'accepted');
    await b2.close();
  } finally {
    h.close();
  }
});
