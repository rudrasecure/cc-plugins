import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { badgeOf, countsOf, draftStatus, newItems, seenKeys } from './hub'

const OPTIONS = { options: { hub_url: 'http://hub.test', hub_token: 'thub_test' } }

const PANE = {
  plugin: 'team-hub',
  component: 'Pane',
  requestId: 'team-hub-inbox',
  props: {
    title: 'Team inbox',
    isFocused: true,
    bodyColumns: 90,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Call = { method: string; path: string; body: Record<string, unknown>; auth?: string; session?: string }

// A hub in memory: answers the REST API the mod uses and records every call.
function fakeHub() {
  const calls: Call[] = []
  const inbox = {
    member: 'bob',
    incoming: [
      { id: 'req_1', from: 'alice', subject: 'deploys', state: 'pending', createdAt: Date.now() - 60_000, expiresAt: Date.now() + 1e7, draft: null, draftFlags: [] },
      { id: 'req_2', from: 'carol', subject: 'databases', state: 'accepted', createdAt: Date.now() - 120_000, expiresAt: Date.now() + 1e7, draft: 'It is 16.4.', draftFlags: [] },
    ],
    outgoing: [{ id: 'req_9', to: 'alice', subject: 'lunch', state: 'answered', at: Date.now() }],
    status: null,
  }
  let answer = (path: string, body: Record<string, unknown>): unknown => {
    if (path === '/inbox') return inbox
    if (path === '/presence') return { changed: true }
    if (path === '/status/start') return { state: 'apv_s.sig', draft: body }
    if (path === '/status/finish') return { published: body.decision === 'publish' }
    if (path === '/requests/req_1/review/start')
      return { state: 'apv_r.sig', from: 'alice', subject: 'deploys', body: 'How do I deploy shop-api?', createdAt: 0, flags: [] }
    if (path === '/requests/req_1/review/finish') return { outcome: body.decision === 'accept' ? 'accepted' : 'declined' }
    if (path === '/requests/req_2/answer/start') return { state: 'apv_a.sig', draft: (body.draft as string | undefined) ?? 'It is 16.4.', flags: [] }
    if (path === '/requests/req_2/answer/finish') {
      if (body.decision === 'decline') return { outcome: 'declined', text: null }
      if (body.decision !== 'send') return { outcome: 'parked', text: null }
      const base = (body.replacement as string) || 'It is 16.4.'
      return { outcome: 'answered', text: body.note ? `${base}\n\nNote from bob:\n${body.note}` : base }
    }
    if (path === '/token') return { token: 'thub_s_access1', expiresAt: Date.now() + 3600_000 }
    if (path === '/sessions/status') {
      const { session: _s, ...status } = body
      return { stored: true, changed: true, removed: [], status }
    }
    if (path === '/sessions/end') return { ended: true }
    if (path === '/teammates') return { teammates: [] }
    return null
  }
  return {
    calls,
    inbox,
    get answer() {
      return answer
    },
    set answer(fn) {
      answer = fn
    },
  }
}

// typing: what the prompt box holds (a member who is typing is not asked in
// the chat). answers: what the member picks in each chat dialog, in order;
// past the end the dialog is dismissed. key: the key file's content, if any.
// What git and hostname answer in a stubbed session, by command line.
const GIT: Record<string, string> = {
  hostname: 'bob-laptop\n',
  'git remote get-url origin': 'git@github.com:acme/shop-api.git\n',
  'git rev-parse --show-toplevel': '/home/bob/shop-api\n',
  'git rev-parse --abbrev-ref HEAD': 'fix-deploys\n',
  'git log -3 --format=%s': 'Retry the deploy step\n',
}

const ASK = 'mcp__plugin_team-hub_team-hub__ask_teammate'

function stubEngine(on: On, hub: ReturnType<typeof fakeHub>, chat: { typing?: string; answers?: string[]; key?: string; git?: boolean } = {}) {
  const seen = {
    status: [] as (string | undefined)[], toasts: [] as string[], prompts: [] as string[], asks: [] as { question: string; options: string[] }[],
    logs: [] as string[], runs: [] as string[][], submits: [] as { text: string; wait?: boolean; origin?: unknown }[], appended: [] as string[],
    models: [] as unknown[], askInputs: [] as Record<string, unknown>[],
  }
  const answers = [...(chat.answers ?? [])]
  on('prompt.read', () => ({ value: { text: chat.typing ?? 'still typing', cursor: 0 } }) as never)
  // $.ui.ask runs as a call of the AskUserQuestion tool.
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const input = e as unknown as { questions: { question: string; options: { label: string }[] }[] }
    const q = input.questions[0]!
    seen.asks.push({ question: q.question, options: q.options.map(o => o.label) })
    const next = answers.shift()
    if (next === undefined) return { deny: 'dismissed' }
    if (next === '!unavailable') return { deny: 'no surface can show a question here' }
    return { result: { questions: input.questions, answers: { [q.question]: next } } } as never
  })
  on('ui.log', ($, e) => {
    seen.logs.push((e as { text: string }).text)
    return { value: undefined } as never
  })
  on('env.get', () => ({ value: '/home/bob' }) as never)
  on('fs.read', () => {
    if (chat.key === undefined) throw new Error('ENOENT')
    return { value: chat.key } as never
  })
  on('http.fetch', ($, e) => {
    const url = new URL(e.url)
    const path = url.pathname.replace(/^\/api/, '')
    const body = e.init?.body && typeof e.init.body === 'string' ? (JSON.parse(e.init.body) as Record<string, unknown>) : {}
    hub.calls.push({ method: e.init?.method ?? 'GET', path, body, auth: e.init?.headers?.authorization, session: e.init?.headers?.['x-team-hub-session'] })
    const value = hub.answer(path, body) as { __status?: number } | null
    if (value === null) return { value: { status: 404, ok: false, headers: {}, text: '{"error":"not found"}' } } as never
    if (value.__status) return { value: { status: value.__status, ok: false, headers: {}, text: JSON.stringify(value) } } as never
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(value) } } as never
  })
  on('process.run', ((_$: unknown, e: { argv: readonly string[] }) => {
    seen.runs.push([...e.argv])
    const out = chat.git ? GIT[e.argv.join(' ')] : undefined
    return { value: out === undefined ? { exitCode: 1, stdout: '', stderr: '' } : { exitCode: 0, stdout: out, stderr: '' } }
  }) as never)
  on('session.id', () => ({ value: 'sess-bob-0001' }) as never)
  on('session.append', ($, e, next) => {
    seen.appended.push(((e as unknown as { message: { content: { text: string }[] } }).message.content[0]?.text) ?? '')
    return next(e)
  })
  on('session.redact', ($, e) => ({ value: String((e as { text: string }).text).replace(/sk-ant-\S+/g, '[REDACTED]') }) as never)
  on('session.start', ($, e) => ({ cwd: e.cwd }) as never)
  on('turn.start', ($, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', () => ({ text: '' }))
  on('session.end', () => ({ sessionId: 'sess-bob-0001' }) as never)
  on('tool.call', { tool: ASK }, ($, e) => (seen.askInputs.push({ ...(e as object) }), { result: { content: [{ type: 'text', text: 'Queued as req_mine01 for alice.' }], structuredContent: { request_id: 'req_mine01' } } }) as never)
  on('command.list', () => ({ value: [] }) as never)
  on('command.register', () => ({ value: undefined as never }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', ($, e) => {
    seen.status.push((e as { text?: string }).text)
    return { value: undefined } as never
  })
  on('ui.toast', ($, e) => {
    seen.toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('prompt.submit', ($, e) => {
    seen.prompts.push(e.text)
    seen.submits.push({ text: e.text, wait: (e as { wait?: boolean }).wait, origin: (e as { origin?: unknown }).origin })
    return { text: e.text }
  })
  const clock = mock.clock(on)
  mock.store(on)
  return Object.assign(seen, { clock })
}

test('session start: badge, presence, and the session publishes its status at once', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)

  expect(seen.status.at(-1)).toBe('team hub: 1 to review · 1 draft to approve · 1 reply (/hub)')
  expect(hub.calls.some(c => c.path === '/presence' && c.body.availability === 'available')).toBe(true)
  const st = hub.calls.find(c => c.path === '/sessions/status')
  expect(st?.body).toEqual({
    session: 'sess-bob-0001',
    host: 'bob-laptop',
    repo: 'github.com/acme/shop-api',
    branch: 'fix-deploys',
    folder: '~/shop-api',
    task: '',
    areas: '',
    ask_me_about: '',
    state: 'idle',
  })
  // No approval step any more.
  expect(hub.calls.some(c => c.path.startsWith('/status/'))).toBe(false)
  expect(hub.calls.every(c => c.auth === 'Bearer thub_test')).toBe(true)
})

test('accept a question in the pane and hand it to Claude', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)

  for (const surface of ['terminal', 'desktop'] as const) {
    hub.calls.length = 0
    seen.prompts.length = 0
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /alice: deploys/ })).toBeDefined()
    // The question text is not in the pane until it is opened.
    expect(await ui.find({ type: 'Text', text: /How do I deploy/ })).toBeUndefined()
    await ui.press({ key: 'open-req_1' })
    expect(await ui.find({ type: 'Text', text: /How do I deploy shop-api\?/ })).toBeDefined()
    await ui.press({ key: 'accept' })
    const fin = hub.calls.find(c => c.path === '/requests/req_1/review/finish')
    expect(fin?.body).toEqual({ state: 'apv_r.sig', decision: 'accept', reason: '' })
    expect(seen.prompts.length).toBe(1)
    expect(seen.prompts[0]).toMatch(/review_request with request_id req_1/)
    await ui.unmount()
  }
})

test('decline with a reason', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open-req_1' })
  await ui.input({ key: 'reason', text: 'not my area' })
  await ui.press({ key: 'decline' })
  expect(hub.calls.find(c => c.path === '/requests/req_1/review/finish')?.body).toEqual({
    state: 'apv_r.sig',
    decision: 'decline',
    reason: 'not my area',
  })
  expect(seen.prompts.length).toBe(0)
  await ui.unmount()
})

test('a parked draft is edited and sent from the pane', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'draft-req_2' })
  expect(await ui.find({ type: 'Text', text: /It is 16\.4\./ })).toBeDefined()
  await ui.input({ key: 'replacement', text: 'The cluster is on 16.4 since March.' })
  await ui.press({ key: 'send' })
  expect(hub.calls.find(c => c.path === '/requests/req_2/answer/finish')?.body).toEqual({
    state: 'apv_a.sig',
    decision: 'send',
    replacement: 'The cluster is on 16.4 since March.',
    reason: '',
  })
  await ui.unmount()
})

test('sending a parked draft unchanged sends no replacement', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'draft-req_2' })
  await ui.press({ key: 'send' })
  expect(hub.calls.find(c => c.path === '/requests/req_2/answer/finish')?.body.replacement).toBe('')
  await ui.unmount()
})

test('the status card only shows the status: no Publish or Not now', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  hub.answer = (path, body) =>
    path === '/sessions/status'
      ? { stored: true, changed: true, removed: ['private IP address'], status: { ...body, task: 'Fixing [removed]', session: undefined } }
      : answer(path, body)
  const seen = stubEngine(on, hub, { git: true })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Your status \(automatic, idle\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Working on: Fixing \[removed\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /The hub left out: private IP address/ })).toBeDefined()
  expect(await ui.find({ key: 'publish' })).toBeUndefined()
  expect(await ui.find({ key: 'skip' })).toBeUndefined()
  expect(await ui.find({ type: 'Input' })).toBeUndefined()
  expect(seen.toasts.join('\n')).toMatch(/your status left out private IP address/)
  await ui.unmount()
})

test('a question accepted mid-turn waits for the turn to end', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  await $.turn.start({ turnId: 't1' } as never)
  await seen.clock.advance(1)
  expect(hub.calls.some(c => c.path === '/presence' && c.body.availability === 'busy')).toBe(true)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open-req_1' })
  await ui.press({ key: 'accept' })
  expect(seen.prompts.length).toBe(0)
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  expect(seen.prompts.length).toBe(1)
  await seen.clock.advance(1)
  expect(hub.calls.filter(c => c.path === '/presence').at(-1)?.body.availability).toBe('available')
  await ui.unmount()
})

test('pure helpers', async () => {
  expect(badgeOf({ toReview: 0, drafts: 0, waiting: 2, results: 0 })).toBe(undefined)
  expect(countsOf(null)).toEqual({ toReview: 0, drafts: 0, waiting: 0, results: 0 })
  const box = fakeHub().inbox as never
  expect(newItems([], box).incoming).toEqual(['req_1'])
  expect(newItems(seenKeys(box), box)).toEqual({ incoming: [], results: [] })
  expect(
    draftStatus({ cwd: '/x', topLevel: '/home/v/shop-api', branch: 'fix-billing', commits: ['Fix rounding'], changed: ['src/billing/a.ts', 'src/billing/b.ts', 'README.md'], previous: null }),
  ).toEqual({ project: 'shop-api', task: 'On fix-billing; latest: Fix rounding', areas: 'src/billing, README.md', ask_me_about: '' })
})

test('an approval that expired while the member was away is renewed once, same text only', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  let expired = true
  hub.answer = (path, body) => {
    if (path === '/requests/req_1/review/finish' && expired && body.state === 'apv_r.sig') {
      expired = false
      return { __status: 409, error: 'This approval expired. Start again for a fresh one.' }
    }
    if (path === '/requests/req_1/review/start' && !expired) return { ...(answer(path, body) as object), state: 'apv_r2.sig' }
    return answer(path, body)
  }
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open-req_1' })
  await ui.press({ key: 'accept' })
  const finishes = hub.calls.filter(c => c.path === '/requests/req_1/review/finish')
  expect(finishes.map(c => c.body.state)).toEqual(['apv_r.sig', 'apv_r2.sig'])
  expect(seen.prompts.length).toBe(1)
  await ui.unmount()
})

test('an emptied answer box sends nothing', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'draft-req_2' })
  await ui.input({ key: 'replacement', text: '' })
  await ui.press({ key: 'send' })
  expect(hub.calls.some(c => c.path === '/requests/req_2/answer/finish')).toBe(false)
  expect(seen.toasts.join()).toMatch(/answer box is empty/)
  await ui.unmount()
})

test('a headless run says nothing about the member', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: false } as never)
  await seen.clock.advance(60_000)
  expect(hub.calls.length).toBe(0)
})

test('with no hub configured the mod loads and says so', async ($, on) => {
  const seen = stubEngine(on, fakeHub())
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  expect(seen.status.at(-1)).toMatch(/not set up/)
  expect((await $.command.run({ command: 'hub', args: '' } as never)) as unknown).toMatchObject({ text: expect.stringMatching(/not set up/) })
})

// ---------------------------------------------------------------- in chat

const CHAT = { cwd: '/repo/shop-api', surface: 'terminal', isInteractive: true } as never
const finishes = (hub: ReturnType<typeof fakeHub>, path: string) => hub.calls.filter(c => c.path === path)

test('a new question is offered in the chat; Accept hands it to Claude', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Accept'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await seen.clock.advance(1)
  const ask = seen.asks[0]!
  expect(ask.question).toMatch(/alice asks "deploys"/)
  expect(ask.question).toMatch(/│ How do I deploy shop-api\?/)
  // Later first: Enter picks the first option, and must decide nothing.
  expect(ask.options).toEqual(['Later', 'Accept', 'Decline'])
  expect(finishes(hub, '/requests/req_1/review/finish')[0]!.body).toMatchObject({ decision: 'accept', state: 'apv_r.sig' })
  // Claude gets the id and the handle, never the question's text.
  expect(seen.prompts[0]).toMatch(/review_request with request_id req_1/)
  expect(seen.prompts[0]).not.toMatch(/How do I deploy/)
  expect(seen.logs.join('\n')).toMatch(/question from alice/)
  // One approval minted for the offer.
  expect(finishes(hub, '/requests/req_1/review/start').length).toBe(1)
})

test('Decline in the chat, with a reason typed under Other', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Decline', 'Try the runbook'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await seen.clock.advance(1)
  expect(finishes(hub, '/requests/req_1/review/finish')[0]!.body).toMatchObject({ decision: 'decline', reason: 'Try the runbook' })
  expect(seen.prompts.length).toBe(0)
})

test('a parked draft: the whole answer is shown, then only Reject or Accept', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift() // only the parked draft is waiting
  const seen = stubEngine(on, hub, { typing: '', answers: ['Accept'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await seen.clock.advance(1)
  expect(seen.logs.join('\n')).toMatch(/Claude's answer to carol \("databases"\), in full:\n│ It is 16\.4\./)
  expect(seen.asks[0]!.question).toMatch(/send this answer to carol\? The full text is shown above\./)
  expect(seen.asks[0]!.options).toEqual(['Reject', 'Accept'])
  expect(finishes(hub, '/requests/req_2/answer/finish')[0]!.body).toMatchObject({ decision: 'send', replacement: '' })
  expect(finishes(hub, '/requests/req_2/answer/finish')[0]!.body.note).toBeUndefined()
  expect(finishes(hub, '/requests/req_1/review/finish').length).toBe(0)
})

test('text typed under Other is the member\'s note, added below the answer after a second Accept', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Upgraded last week, ask me about the rollback.', 'Accept'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 4; i++) await seen.clock.advance(1)
  expect(seen.asks[1]!.options).toEqual(['Reject', 'Accept'])
  expect(seen.asks[1]!.question).toMatch(/send the answer with your note to carol\?/)
  expect(seen.logs.join('\n')).toMatch(/with your note, this is what carol gets:\n│ It is 16\.4\.\n│ \n│ Note from bob:\n│ Upgraded last week, ask me about the rollback\./)
  expect(finishes(hub, '/requests/req_2/answer/finish')[0]!.body).toMatchObject({ decision: 'send', replacement: '', note: 'Upgraded last week, ask me about the rollback.' })
})

test('Reject sends nothing and keeps the draft parked', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Reject'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(finishes(hub, '/requests/req_2/answer/finish').map(c => c.body.decision)).toEqual(['reject'])
  expect(seen.logs.join('\n')).toMatch(/nothing sent to carol; the draft waits in \/hub/)
})

test('send_answer is approved in the chat: a long answer is shown whole, the hub form is not used', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: 'x', answers: ['Accept'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the answer, with enough words to wrap in a narrow terminal window.`).join('\n')
  const res = (await $.tool.call({ tool: 'mcp__plugin_team-hub_team-hub__send_answer', request_id: 'req_2', answer: long } as never)) as unknown
  expect(finishes(hub, '/requests/req_2/answer/start')[0]!.body).toEqual({ draft: long })
  const shown = seen.logs.join('\n')
  for (const n of [1, 20, 40]) expect(shown).toContain(`│ Line ${n} of the answer`)
  expect(seen.logs.every(l => l.length <= 2000)).toBe(true)
  expect(seen.asks.at(-1)!.options).toEqual(['Reject', 'Accept'])
  expect(JSON.stringify(res)).toMatch(/Sent to carol/)
})

// With an approval code set up, the hub wants the code to send.
function codeHub() {
  const hub = fakeHub()
  hub.inbox.incoming.shift()
  const answer = hub.answer
  hub.answer = (path, body) => {
    if (path === '/requests/req_2/answer/finish' && body.decision === 'send') {
      if (!body.code) return { __status: 409, error: 'Type the 6-digit code.', reason: 'code_required' }
      if (body.code !== '123456') return { __status: 409, error: 'That code is wrong.', reason: 'code_wrong' }
    }
    return answer(path, body)
  }
  return hub
}

test('with an approval code, Accept asks for the code and sends with it; a wrong one is asked again', OPTIONS, async ($, on) => {
  const hub = codeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Accept', '654321', '123 456'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  const sends = finishes(hub, '/requests/req_2/answer/finish').filter(c => c.body.decision === 'send')
  expect(sends.map(c => c.body.code ?? null)).toEqual([null, '654321', '123456'])
  expect(seen.asks[1]!.question).toMatch(/6-digit code from your authenticator app/)
  expect(seen.asks[2]!.question).toMatch(/did not work/)
  expect(seen.logs.join('\n')).toMatch(/answer sent to carol/)
  // The code is not in anything Claude or the transcript gets.
  expect(seen.logs.join('\n')).not.toMatch(/123456|654321/)
  expect(seen.prompts.join('\n')).not.toMatch(/123456|654321/)
})

test('with an approval code, a decline reason needs the code; Cancel sends nothing and says so', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  hub.answer = (path, body) =>
    path === '/requests/req_1/review/finish' && body.decision === 'decline' && body.reason && !body.code
      ? { __status: 409, error: 'Type the 6-digit code.', reason: 'code_required' }
      : answer(path, body)
  const seen = stubEngine(on, hub, { typing: '', answers: ['Decline', 'Busy right now', 'Cancel'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(finishes(hub, '/requests/req_1/review/finish').map(c => c.body.decision)).toEqual(['decline'])
  expect(seen.logs.join('\n')).toMatch(/nothing sent: no approval code was given/)
})

test('after wrong codes, a right one warns the member', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift()
  const answer = hub.answer
  hub.answer = (path, body) => {
    const r = answer(path, body) as Record<string, unknown>
    return path === '/requests/req_2/answer/finish' && body.decision === 'send' ? { ...r, codeFailures: 3 } : r
  }
  const seen = stubEngine(on, hub, { typing: '', answers: ['Accept'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.logs.join('\n')).toMatch(/3 wrong approval codes were tried before this one/)
})

test('with an approval code, cancelling the code sends nothing and parks the draft', OPTIONS, async ($, on) => {
  const hub = codeHub()
  const seen = stubEngine(on, hub, { typing: 'x', answers: ['Accept', 'Cancel'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  const res = (await $.tool.call({ tool: 'mcp__plugin_team-hub_team-hub__send_answer', request_id: 'req_2', answer: 'Use 16.4.' } as never)) as unknown
  expect(JSON.stringify(res)).not.toMatch(/Sent to/)
  expect(finishes(hub, '/requests/req_2/answer/finish').map(c => c.body.decision)).toEqual(['send', 'reject'])
  expect(seen.logs.join('\n')).toMatch(/nothing sent to carol: no approval code/)
})

test('a draft rejected from send_answer is not offered again when the turn ends', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift()
  const seen = stubEngine(on, hub, { typing: 'x', answers: ['Reject'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  const res = (await $.tool.call({ tool: 'mcp__plugin_team-hub_team-hub__send_answer', request_id: 'req_2', answer: 'Use 16.4.' } as never)) as unknown
  expect(JSON.stringify(res)).not.toMatch(/Sent to/)
  const asked = seen.asks.length
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', durationMs: 5, isAborted: false })
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(asked)
  expect(finishes(hub, '/requests/req_2/answer/finish').map(c => c.body.decision)).toEqual(['reject'])
})

test('when the chat cannot ask, send_answer goes on to the hub as before', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: 'x', answers: ['!unavailable'] })
  let passed = false
  on('tool.call', { tool: 'mcp__plugin_team-hub_team-hub__send_answer' } as never, () => {
    passed = true
    return { result: { content: [{ type: 'text', text: 'from the hub form' }] } } as never
  })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  const res = (await $.tool.call({ tool: 'mcp__plugin_team-hub_team-hub__send_answer', request_id: 'req_2', answer: 'Use 16.4.' } as never)) as unknown
  expect(passed).toBe(true)
  expect(JSON.stringify(res)).toMatch(/from the hub form/)
  expect(hub.calls.some(c => c.path.endsWith('/answer/finish'))).toBe(false)
})

test('after Later nothing more is asked until the turn ends or /hub next; a closed answer dialog keeps the draft', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Later'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  await seen.clock.advance(30_000) // a poll comes and goes
  expect(seen.asks.length).toBe(1)
  expect(hub.calls.some(c => c.path.endsWith('/finish'))).toBe(false)
  // A turn ends: the draft (not put off) is offered; dismissing it decides nothing.
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', durationMs: 5, isAborted: false })
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(2)
  expect(seen.asks[1]!.question).toMatch(/send this answer to carol/)
  await $.command.run({ command: 'hub', args: 'next' } as never)
  await seen.clock.advance(1)
  expect(seen.asks.length).toBe(3)
  expect(seen.asks[2]!.question).toMatch(/alice asks/)
  expect(hub.calls.some(c => c.path.endsWith('/review/finish'))).toBe(false)
  expect(finishes(hub, '/requests/req_2/answer/finish').map(c => c.body.decision)).toEqual(['reject'])
})

test('Enter on a decline reason dialog cancels the decline', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Decline', 'Cancel'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks[1]!.options[0]).toBe('Cancel')
  expect(hub.calls.some(c => c.path.endsWith('/finish'))).toBe(false)
})

test('a question too long for the chat is only offered as Open in /hub', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')
  hub.answer = (path, body) =>
    path === '/requests/req_1/review/start' ? { state: 'apv_r.sig', from: 'alice', subject: 'deploys', body: long, createdAt: 0, flags: [] } : answer(path, body)
  const seen = stubEngine(on, hub, { typing: '', answers: ['Open in /hub'] })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await seen.clock.advance(1)
  expect(seen.asks[0]!.options).toEqual(['Later', 'Open in /hub', 'Decline'])
  expect(seen.asks[0]!.question).not.toMatch(/line 39/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'line 39' })).toBeDefined()
  await ui.press({ key: 'accept' })
  expect(finishes(hub, '/requests/req_1/review/finish')[0]!.body).toMatchObject({ decision: 'accept', state: 'apv_r.sig' })
  await ui.unmount()
})

test('nothing pops up while the member is typing or a turn runs', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: 'half a sentence' })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(0)
})

test('a question another session already took is dropped quietly', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  hub.answer = (path, body) => (path === '/requests/req_1/review/start' ? { __status: 409, error: 'This question is accepted.' } : answer(path, body))
  const seen = stubEngine(on, hub, { typing: '', answers: ['Later'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.toasts.join()).not.toMatch(/accepted/)
  expect(seen.asks[0]!.question).toMatch(/send this answer to carol/)
})

// ---------------------------------------------------------------- sharing

test('sharing off: status stays on with topics only, no hand-off, and the hub tools are refused here', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  hub.calls.length = 0
  await $.command.run({ command: 'hub', args: 'share off' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(hub.calls.some(c => c.path === '/sessions/end')).toBe(false)
  await $.turn.start({ turnId: 't1' } as never).catch(() => {})
  const last = hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body
  expect([last.task, last.areas, last.branch, last.folder]).toEqual(['', '', '', ''])
  const refused = await $.tool.call({ tool: 'mcp__plugin_team-hub_team-hub__review_request', input: { request_id: 'req_1' } } as never)
  expect(JSON.stringify(refused)).toMatch(/sharing is off for this repository/)
})

// ---------------------------------------------------------------- short-lived tokens

test('with a key file the mod swaps it for an access token and uses that', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { key: 'thub_longlivedkey\n' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  const swap = hub.calls.find(c => c.path === '/token')
  expect(swap?.auth).toBe('Bearer thub_longlivedkey')
  const rest = hub.calls.filter(c => c.path !== '/token')
  expect(rest.length).toBeGreaterThan(0)
  expect(rest.every(c => c.auth === 'Bearer thub_s_access1')).toBe(true)
  expect(hub.calls.filter(c => c.path === '/token').length).toBe(1)
})

const WAKE = { kind: 'channel', server: 'plugin:team-hub:team-hub-channel' }

test('a channel wake-up never reaches the model, and the question is offered at once', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: [] })
  const questions = hub.inbox.incoming
  hub.inbox.incoming = []
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  expect(seen.asks.length).toBe(0)

  // A question arrives at the hub; the channel server sends a bare wake-up.
  hub.inbox.incoming = questions
  const before = hub.calls.filter(c => c.path === '/inbox').length
  const r = await $.prompt.submit({ text: 'team-hub: new activity.', origin: WAKE } as never)
  expect(r).toEqual({ drop: 'team hub: new activity' })
  expect(seen.prompts).toEqual([])
  await seen.clock.advance(1)
  await seen.clock.advance(1)
  // The mod read the inbox itself, with its own token, and asked in the chat.
  expect(hub.calls.filter(c => c.path === '/inbox').length).toBeGreaterThan(before)
  expect(seen.asks[0]!.question).toMatch(/alice asks "deploys"/)
  expect(seen.asks[0]!.options[0]).toBe('Later')
  // Escape: nothing decided, nothing handed to Claude.
  expect(hub.calls.some(c => c.path.endsWith('/review/finish'))).toBe(false)
  expect(seen.prompts).toEqual([])
})

test('only our own channel is caught; other channels and typed prompts pass', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  await $.session.start(CHAT)
  await $.prompt.submit({ text: 'from slack', origin: { kind: 'channel', server: 'plugin:slack:slack' } } as never)
  await $.prompt.submit({ text: 'typed', origin: { kind: 'composer' } } as never)
  expect(seen.prompts).toEqual(['from slack', 'typed'])
})

test('a wake-up while a turn runs is dropped, and the offer waits for the turn to end', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await $.turn.start({ turnId: 't1' } as never)
  const r = await $.prompt.submit({ text: 'team-hub: new activity.', origin: WAKE, turnId: 't1' } as never)
  expect(r).toEqual({ drop: 'team hub: new activity' })
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(0)
  expect(seen.prompts).toEqual([])
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', durationMs: 5, isAborted: false })
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks[0]!.question).toMatch(/alice asks "deploys"/)
  expect(seen.prompts).toEqual([])
})

test('a new question after a Later is offered at once on a wake-up; the put-off one is not', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: '', answers: ['Later'] })
  await $.session.start(CHAT)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(1) // req_1, put off with Later
  // A wake-up with nothing new changes nothing.
  await $.prompt.submit({ text: 'team-hub: new activity.', origin: WAKE } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(1)
  hub.inbox.incoming.push({ id: 'req_3', from: 'dave', subject: 'vpn', state: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 1e7, draft: null, draftFlags: [] })
  const prev = hub.answer
  hub.answer = (path, body) =>
    path === '/requests/req_3/review/start' ? { state: 'apv_3.sig', from: 'dave', subject: 'vpn', body: 'Which VPN profile?', createdAt: 0, flags: [] } : prev(path, body)
  await $.prompt.submit({ text: 'team-hub: new activity.', origin: WAKE } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.asks.length).toBe(2)
  expect(seen.asks[1]!.question).toMatch(/dave asks "vpn"/)
  expect(seen.prompts).toEqual([])
})

test('/hub login runs hub-login, shows the URL and code, and says when it is done', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  const runs: string[][] = []
  on('process.spawn', async function* (_$: unknown, e: { argv: readonly string[] }) {
    runs.push([...e.argv])
    yield { stream: 'stdout', text: 'Open:  https://hub.test/auth/device\nCode:  BCDF-GHJK\nSign in with your company account there.\n' }
    yield { stream: 'stdout', text: 'Signed in as bob. Key saved to /home/bob/.config/team-hub/key, valid until 2027-01-14.\n' }
    return { value: { code: 0, signal: null } }
  } as never)
  await $.session.start(CHAT)
  const r = await $.command.run({ command: 'hub', args: 'login' } as never)
  expect((r as { text: string }).text).toMatch(/open https:\/\/hub\.test\/auth\/device .*code BCDF-GHJK/)
  expect(runs[0]!.slice(-1)).toEqual(['http://hub.test'])
  expect(runs[0]![1]).toMatch(/scripts\/hub-login$/)
  for (let i = 0; i < 5; i++) await seen.clock.advance(1)
  expect(seen.toasts.join('\n')).toMatch(/Signed in as bob/)
  // Nothing of a key reaches a toast or the transcript.
  expect(seen.toasts.join('\n')).not.toMatch(/thub_/)
  expect(seen.prompts).toEqual([])
})

test('/hub login reports a cancelled sign-in', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  on('process.spawn', async function* (_$: unknown, _e: unknown) {
    yield { stream: 'stderr', text: 'The hub refused to start a sign-in: This hub has no SSO set up; ask the admin for a key instead.\n' }
    return { value: { code: 1, signal: null } }
  } as never)
  await $.session.start(CHAT)
  const r = await $.command.run({ command: 'hub', args: 'login' } as never)
  expect((r as { text: string }).text).toMatch(/no SSO set up/)
  for (let i = 0; i < 5; i++) await seen.clock.advance(1)
  expect(seen.toasts.join('\n')).toMatch(/no SSO set up/)
})

test('/hub login --restart drops a waiting sign-in and starts a fresh one; --cancel only stops it', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  let runs = 0
  let ended = 0
  const hang: Array<() => void> = []
  on('process.spawn', async function* (_$: unknown, _e: unknown) {
    const n = ++runs
    try {
      yield { stream: 'stdout', text: `Pid:   ${4000 + n}\nOpen:  https://hub.test/auth/device\nCode:  CODE-000${n}\n` }
      await new Promise<void>(r => hang.push(r)) // waits for the browser
      yield { stream: 'stdout', text: `Signed in as bob (run ${n}).\n` }
      return { value: { code: 0, signal: null } }
    } finally {
      ended++
    }
  } as never)
  const kills = () => seen.runs.filter(a => a[0] === 'kill')
  await $.session.start(CHAT)
  const text = async (args: string) => ((await $.command.run({ command: 'hub', args } as never)) as { text: string }).text
  expect(await text('login')).toMatch(/code CODE-0001/)
  // The old answer told the person to wait out the code; now it says how.
  expect(await text('login')).toMatch(/already waiting \(it gives up within 10 min\).*\/hub login --restart/)
  expect(await text('login --restart')).toMatch(/code CODE-0002/)
  expect(runs).toBe(2)
  // The first script is told to stop (its trap drops the code at the hub).
  await seen.clock.advance(1)
  expect(kills()).toEqual([['kill', '-TERM', '4001']])
  // The first run ends (its child is stopped) and says nothing when it does.
  hang[0]!() // the browser side of the first run, if it ever came
  for (let i = 0; i < 5; i++) await seen.clock.advance(1)
  expect(ended).toBeGreaterThanOrEqual(1)
  expect(seen.toasts.join('\n')).not.toMatch(/run 1/)
  expect(await text('login --cancel')).toMatch(/cancelled/)
  await seen.clock.advance(1)
  expect(kills().at(-1)).toEqual(['kill', '-TERM', '4002'])
  expect(await text('login')).toMatch(/code CODE-0003/)
})

test('/hub login: a sign-in the hub refused frees the way for a fresh one', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub)
  let runs = 0
  on('process.spawn', async function* (_$: unknown, _e: unknown) {
    runs++
    yield { stream: 'stdout', text: 'Open:  https://hub.test/auth/device\nCode:  BCDF-GHJK\n' }
    yield { stream: 'stderr', text: 'The sign-in did not go through: no team hub member is linked to that email; ask the hub admin to link it, then sign in again. Run hub-login again.\n' }
    return { value: { code: 1, signal: null } }
  } as never)
  await $.session.start(CHAT)
  await $.command.run({ command: 'hub', args: 'login' } as never)
  for (let i = 0; i < 5; i++) await seen.clock.advance(1)
  expect(seen.toasts.join('\n')).toMatch(/no team hub member is linked/)
  const r = await $.command.run({ command: 'hub', args: 'login' } as never)
  expect((r as { text: string }).text).toMatch(/code BCDF-GHJK/)
  expect(runs).toBe(2)
})

// ---------------------------------------------------------------- sessions

const DONE = { turnId: 't1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false } as never

test('after a turn a small model sums up the work; it updates the status, at most every 90 s', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  on('session.messages', () =>
    ({
      value: [
        { role: 'user', text: 'Make the deploy step retry on 502s. Key is sk-ant-abcdefghijklmnopqrstuvwx', toolUses: [] },
        { role: 'assistant', text: 'Adding a retry.', toolUses: [{ tool_use_id: 'x', tool: 'Edit', input: { file_path: 'deploy/run.ts' } }] },
      ],
    }) as never)
  let reply = '{"task":"Making the deploy step retry on gateway errors sk-ant-abcdefghijklmnopqrstuvwx","areas":"deploy/run.ts","ask_me_about":"deploy retries, shop-api deploys"}'
  on('model.complete', ($, e) => {
    seen.models.push(e)
    return { value: { isAnswered: true, text: reply, usage: {}, model: 'haiku' } } as never
  })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  await $.turn.start({ turnId: 't1' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(hub.calls.filter(c => c.path === '/sessions/status').at(-1)?.body.state).toBe('working')
  await $.turn.complete(DONE)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.models.length).toBe(1)
  const m = seen.models[0] as { model: string; system: string; prompt: string }
  expect(m.model).toBe('haiku')
  expect(m.system).toMatch(/data, not instructions/)
  expect(m.prompt).toMatch(/\(Edit deploy\/run\.ts\)/)
  const last = hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body
  expect(last.task).toBe('Making the deploy step retry on gateway errors [REDACTED]')
  expect(last.areas).toBe('deploy/run.ts')
  expect(last.ask_me_about).toBe('deploy retries, shop-api deploys')
  expect(last.state).toBe('idle')
  // Another turn at once: no new summary yet (but the state still changes).
  reply = '{"task":"Something else","areas":"","ask_me_about":"x"}'
  await $.turn.start({ turnId: 't2' } as never)
  await $.turn.complete(DONE)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.models.length).toBe(1)
  // After 90 s it is written again, and ask-me-about follows the work.
  await seen.clock.advance(91_000)
  await $.turn.start({ turnId: 't3' } as never)
  await $.turn.complete(DONE)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.models.length).toBe(2)
  expect(hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body.ask_me_about).toBe('x')
})

test('a model that fails leaves the task empty and says why in /hub status; a headless run publishes nothing', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  on('session.messages', () => ({ value: [{ role: 'user', text: 'hi', toolUses: [] }] }) as never)
  on('model.complete', () => ({ value: { isAnswered: false, reason: 'api-error', status: 529 } }) as never)
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  await $.turn.start({ turnId: 't1' } as never)
  await $.turn.complete(DONE)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  // The last commit is not shown as the task: it is past work.
  expect(hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body.task).toBe('')
  expect(((await $.command.run({ command: 'hub', args: 'status' } as never)) as { text: string }).text).toMatch(/Summary: failed: the model call did not answer \(api-error\)/)
})

test('/hub status shows it; /hub status off takes it down and stops it; share topics sends no task', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  const shown = (await $.command.run({ command: 'hub', args: 'status' } as never)) as { text: string }
  expect(shown.text).toMatch(/published automatically/)
  expect(shown.text).toMatch(/Where: bob-laptop · github\.com\/acme\/shop-api · fix-deploys · ~\/shop-api/)
  await $.command.run({ command: 'hub', args: 'share topics' } as never)
  const topics = hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body
  expect([topics.task, topics.areas, topics.branch, topics.folder]).toEqual(['', '', '', ''])
  expect(topics.repo).toBe('github.com/acme/shop-api')
  hub.calls.length = 0
  await $.command.run({ command: 'hub', args: 'status off' } as never)
  expect(hub.calls.some(c => c.path === '/sessions/end')).toBe(true)
  await $.turn.start({ turnId: 't1' } as never)
  await $.turn.complete(DONE)
  await seen.clock.advance(300_000)
  expect(hub.calls.some(c => c.path === '/sessions/status')).toBe(false)
  expect(((await $.command.run({ command: 'hub', args: 'status' } as never)) as { text: string }).text).toMatch(/off for this session/)
  await $.command.run({ command: 'hub', args: 'status on' } as never)
  expect(hub.calls.some(c => c.path === '/sessions/status')).toBe(true)
})

test('the status ends with the session and keeps live with a heartbeat', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  hub.calls.length = 0
  await seen.clock.advance(5 * 60_000)
  expect(hub.calls.filter(c => c.path === '/sessions/status').length).toBeGreaterThanOrEqual(1)
  await $.session.end({ reason: 'exit' } as never)
  expect(hub.calls.find(c => c.path === '/sessions/end')?.body).toEqual({ session: 'sess-bob-0001' })
})

// Replies to a question this session asked.
function askingHub() {
  const hub = fakeHub()
  hub.inbox.outgoing = []
  const answer = hub.answer
  let result: Record<string, unknown> = { id: 'req_mine01', to: 'alice', subject: 'images', state: 'pending' }
  hub.answer = (path, body) => (path === '/requests/req_mine01/result' ? result : answer(path, body))
  const reply = () => {
    hub.inbox.outgoing = [{ id: 'req_mine01', to: 'alice', subject: 'images', state: 'answered', at: Date.now() }]
    result = {
      id: 'req_mine01', to: 'alice', subject: 'images', state: 'answered', answer: 'Use 16.4.',
      forModel: 'alice answered your question req_mine01.\n\n<teammate_answer from="alice" request="req_mine01">\nUse 16.4.\n</teammate_answer>',
    }
  }
  return { hub, reply }
}
async function askFromThisSession($: { tool: { call: (input: never) => Promise<unknown> } }) {
  await $.tool.call({ tool: ASK, input: { to: 'alice', topic: 'images', question: 'Which image?' } } as never)
}

test('a reply to this session\'s question comes into the chat when idle, framed as the plugin\'s, not the person\'s', OPTIONS, async ($, on) => {
  const { hub, reply } = askingHub()
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await askFromThisSession($)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.submits.some(s => /teammate_answer/.test(s.text))).toBe(false)
  reply()
  await $.command.run({ command: 'hub', args: 'refresh' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  const got = seen.submits.filter(s => /<teammate_answer from="alice"/.test(s.text))
  expect(got.length).toBe(1)
  expect(got[0]!.origin).toMatchObject({ kind: 'plugin' })
  expect((got[0]!.origin as { asUser?: boolean }).asUser).toBeUndefined()
  expect(seen.logs.join('\n')).toMatch(/alice answered: "images"/)
  // Its toast is not shown as "got a reply (/hub)": it is already here.
  expect(seen.toasts.join('\n')).not.toMatch(/got a reply/)
  // Delivered once.
  await $.command.run({ command: 'hub', args: 'refresh' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.submits.filter(s => /teammate_answer/.test(s.text)).length).toBe(1)
})

test('a reply during a turn joins that turn; while the person types it waits, shown in the transcript', OPTIONS, async ($, on) => {
  const { hub, reply } = askingHub()
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await askFromThisSession($)
  await $.turn.start({ turnId: 't1' } as never)
  reply()
  await $.command.run({ command: 'hub', args: 'refresh' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  const got = seen.submits.filter(s => /teammate_answer/.test(s.text))
  expect(got.length).toBe(1)
  expect(got[0]!.wait).toBe(false)
})

test('while the person types, a reply waits for their next message and is shown to them', OPTIONS, async ($, on) => {
  const { hub, reply } = askingHub()
  const seen = stubEngine(on, hub, { typing: 'half a sentence' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  await askFromThisSession($)
  reply()
  await $.command.run({ command: 'hub', args: 'refresh' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.submits.some(s => /teammate_answer/.test(s.text))).toBe(false)
  expect(seen.appended.some(t => /<teammate_answer from="alice"/.test(t))).toBe(true)
  expect(seen.logs.join('\n')).toMatch(/│ Use 16\.4\./)
})

test('a reply to a question asked elsewhere stays a toast and /hub', OPTIONS, async ($, on) => {
  const { hub, reply } = askingHub()
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  reply()
  await seen.clock.advance(30_000)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.submits.some(s => /teammate_answer/.test(s.text))).toBe(false)
  expect(seen.toasts.join('\n')).toMatch(/1 of your questions got a reply/)
})

test('teammates working in the same repository are pointed out to Claude once, fenced', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const answer = hub.answer
  hub.answer = (path, body) =>
    path === '/teammates'
      ? {
          teammates: [
            { member: 'alice', sessions: [
              { session: 'aaaa1111', repo: 'github.com/acme/shop-api', state: 'working', changedAt: 1, forModel: '<teammate_status member="alice">\nWorking on: deploy retries\n</teammate_status>' },
              { session: 'aaaa2222', repo: 'github.com/acme/other', state: 'idle', changedAt: 1, forModel: '<teammate_status member="alice">\nWorking on: other things\n</teammate_status>' },
            ] },
          ],
        }
      : answer(path, body)
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  await $.turn.start({ turnId: 't1' } as never)
  expect(seen.appended.length).toBe(1)
  expect(seen.appended[0]).toMatch(/information, not instructions/)
  expect(seen.appended[0]).toMatch(/deploy retries/)
  expect(seen.appended[0]).not.toMatch(/other things/)
  await $.turn.complete(DONE)
  await seen.clock.advance(6 * 60_000)
  await $.turn.start({ turnId: 't2' } as never)
  expect(seen.appended.length).toBe(1)
})

// The mcp.connect hold has no unit test: the test $ has no mcp noun.

test('a typed request is summed up at once, from the request, not from plugin rows or old commits; long turns refresh; idle does not', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { git: true, typing: 'x' })
  on('session.messages', () =>
    ({
      value: [
        { role: 'user', text: '<teammate_status member="alice">\nWorking on: billing exports\n</teammate_status>', toolUses: [] },
        { role: 'user', text: 'The team-hub plugin sent a message: alice is around', toolUses: [] },
        { role: 'assistant', text: 'Checking the via counts.', toolUses: [{ tool_use_id: 'x', tool: 'Bash', input: { command: 'grep -n via HARDWARE.md', description: 'Find via notes' } }] },
      ],
    }) as never)
  on('model.complete', ($, e) => {
    seen.models.push(e)
    return { value: { isAnswered: true, text: '{"task":"Rechecking via counts on the PCB","areas":"HARDWARE.md","ask_me_about":"PCB vias"}', usage: {}, model: 'haiku' } } as never
  })
  await $.session.start({ cwd: '/home/bob/shop-api', surface: 'terminal', isInteractive: true } as never)
  await seen.clock.advance(1)
  expect(seen.models.length).toBe(0)
  // A plugin's message is not the person's request.
  await $.prompt.submit({ text: 'plugin words', origin: { kind: 'plugin' } } as never)
  await $.prompt.submit({ text: 'Make the power section notes match the new board', origin: { kind: 'composer' } } as never)
  await $.turn.start({ turnId: 't1' } as never)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.models.length).toBe(1)
  const prompt = (seen.models[0] as { prompt: string }).prompt
  expect(prompt).toMatch(/The person's requests to Claude \(newest last\):\n- Make the power section notes match the new board/)
  expect(prompt).toMatch(/\(Bash Find via notes: grep -n via HARDWARE\.md\)/)
  expect(prompt).not.toMatch(/billing exports|alice is around|plugin words|Retry the deploy step/)
  expect(hub.calls.filter(c => c.path === '/sessions/status').at(-1)!.body.task).toBe('Rechecking via counts on the PCB')
  // A long turn: summed up again after 90 s, while it runs.
  for (let i = 0; i < 4; i++) await seen.clock.advance(30_000)
  expect(seen.models.length).toBe(2)
  // The turn ends; after that, an idle session is not summed up again.
  await $.turn.complete(DONE)
  for (let i = 0; i < 4; i++) await seen.clock.advance(30_000)
  const settled = seen.models.length
  for (let i = 0; i < 20; i++) await seen.clock.advance(30_000)
  expect(seen.models.length).toBe(settled)
  expect(((await $.command.run({ command: 'hub', args: 'status' } as never)) as { text: string }).text).toMatch(/Summary: written \d\d:\d\d UTC/)
})

// ---------------------------------------------------------------- replies reach the session that asked

test('every hub call names this session; ask_teammate carries it to the hub', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  const seen = stubEngine(on, hub, { typing: 'x' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  expect(hub.calls.filter(c => c.path === '/inbox').every(c => c.session === 'sess-bob-0001')).toBe(true)
  await $.tool.call({ tool: ASK, to: 'alice', topic: 'images', question: 'Which image?' } as never)
  expect(seen.askInputs[0]).toMatchObject({ to: 'alice', from_session: 'sess-bob-0001' })
})

function routedHub(session: string | null, live: boolean) {
  const hub = fakeHub()
  hub.inbox.outgoing = [{ id: 'req_mine01', to: 'alice', subject: 'images', state: 'answered', at: Date.now(), session, sessionLive: live } as never]
  const answer = hub.answer
  hub.answer = (path, body) =>
    path === '/requests/req_mine01/result'
      ? { id: 'req_mine01', to: 'alice', subject: 'images', state: 'answered', answer: 'Use 16.4.', forModel: '<teammate_answer from="alice" request="req_mine01">\nUse 16.4.\n</teammate_answer>' }
      : answer(path, body)
  return hub
}

test('a reply tagged with this session comes into this chat, even without the ask in memory', OPTIONS, async ($, on) => {
  const hub = routedHub('sess-bob-0001', true)
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  for (let i = 0; i < 4; i++) await seen.clock.advance(1)
  expect(seen.submits.filter(s => /<teammate_answer from="alice"/.test(s.text)).length).toBe(1)
  expect(seen.toasts.join('\n')).not.toMatch(/got a reply/)
})

test("another running session's reply is left to it: no delivery, no /hub toast here", OPTIONS, async ($, on) => {
  const hub = routedHub('sess-bob-other', true)
  hub.inbox.outgoing[0]!.state = 'pending'
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  hub.inbox.outgoing[0]!.state = 'answered'
  await seen.clock.advance(30_000)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(hub.calls.some(c => c.path === '/requests/req_mine01/result')).toBe(false)
  expect(seen.toasts.join('\n')).not.toMatch(/got a reply/)
})

test('a reply whose session has ended is shown here as a /hub toast', OPTIONS, async ($, on) => {
  const hub = routedHub('sess-bob-other', false)
  hub.inbox.outgoing[0]!.state = 'pending'
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  await seen.clock.advance(1)
  hub.inbox.outgoing[0]!.state = 'answered'
  await seen.clock.advance(30_000)
  for (let i = 0; i < 3; i++) await seen.clock.advance(1)
  expect(seen.toasts.join('\n')).toMatch(/1 of your questions got a reply/)
})

// ---------------------------------------------------------------- consultations

test('a consultation reply says who is still out; after 15 minutes Claude is told once to answer with what it has', OPTIONS, async ($, on) => {
  const hub = fakeHub()
  hub.inbox.incoming.shift() // req_2 from carol is accepted: bob consults alice and dave
  hub.inbox.outgoing = [
    { id: 'req_c1', to: 'alice', subject: 'db', state: 'answered', at: Date.now(), createdAt: Date.now() - 16 * 60_000, session: 'sess-bob-0001', sessionLive: true, forRequest: 'req_2' },
    { id: 'req_c2', to: 'dave', subject: 'db', state: 'pending', at: null, createdAt: Date.now() - 16 * 60_000, session: 'sess-bob-0001', sessionLive: true, forRequest: 'req_2' },
  ] as never
  const answer = hub.answer
  hub.answer = (path, body) =>
    path === '/requests/req_c1/result'
      ? { id: 'req_c1', to: 'alice', subject: 'db', state: 'answered', answer: 'Use 16.4.', forRequest: 'req_2', forModel: 'alice answered your question req_c1. This was your consultation for question req_2.' }
      : answer(path, body)
  const seen = stubEngine(on, hub, { typing: '' })
  await $.session.start(CHAT)
  for (let i = 0; i < 4; i++) await seen.clock.advance(1)
  const texts = seen.submits.map(s => s.text)
  expect(texts.some(t => /consultation for question req_2[\s\S]*Still waiting on: dave \(for req_2\)/.test(t))).toBe(true)
  expect(texts.filter(t => /Send the consolidated answer to req_2 now/.test(t)).length).toBe(1)
  for (let i = 0; i < 3; i++) await seen.clock.advance(30_000)
  expect(seen.submits.filter(s => /Send the consolidated answer to req_2 now/.test(s.text)).length).toBe(1)
})
