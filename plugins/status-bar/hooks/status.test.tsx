import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { cpuPercent, limitLabel, meter, modelName, parseMeminfo, parseProcStat, parseVmStat } from './stats'

const STAT = 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 2 3 4\n'
const MEMINFO = 'MemTotal:       16000000 kB\nMemFree:  1000000 kB\nMemAvailable:    4000000 kB\n'

const HINT = {
  plugin: 'status-bar',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const

// Answers what the engine would: a Linux host on branch main, Opus, limits.
function engine(on: On) {
  const store = new Map<string, unknown>()
  on('process.run', ($, e) => {
    const argv = e.argv.join(' ')
    const out = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } }) as never
    if (argv === 'uname -s') return out('Linux\n')
    if (argv.startsWith('cat /proc/stat')) return out(STAT + MEMINFO)
    if (argv === 'git rev-parse --abbrev-ref HEAD') return out('main\n')
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 200000, tokens: 82000, percent: 41 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 34.2 },
        { kind: 'seven_day', percentUsed: 91 },
      ],
    },
  }))
  on('store.get', ($, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', ($, e) => {
    store.set(e.key, e.value)
    return { value: undefined } as never
  })
  on('command.list', () => ({ value: [] }) as never)
  on('command.register', () => ({ value: undefined as never }))
  on('clock.every', () => ({ value: undefined as never }))
  on('session.start', ($, e) => ({ cwd: e.cwd }) as never)
  // The engine's own hint line.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  return store
}

test('CPU comes from the change in /proc/stat; RAM leaves out what is available', () => {
  const a = parseProcStat(STAT)!
  const b = parseProcStat('cpu  150 0 150 750 100 0 0 0\n')!
  expect(cpuPercent(a, b)).toBe(67)
  expect(cpuPercent(a, a)).toBeNull()
  expect(parseMeminfo(MEMINFO)).toBe(75)
  expect(parseMeminfo('nothing')).toBeNull()
})

test('macOS RAM counts active, wired and compressed pages', () => {
  const vm =
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' +
    'Pages active:   100000.\nPages wired down:  50000.\nPages occupied by compressor:  50000.\n'
  expect(parseVmStat(vm, 16384 * 400000)).toBe(50)
})

test('model ids read as names; limits get short labels; meters fill', () => {
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-sonnet-5-5[1m]')).toBe('Sonnet 5.5 1M')
  expect(modelName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
  expect(modelName('gpt-x')).toBe('gpt-x')
  expect(limitLabel('five_hour')).toBe('5h')
  expect(limitLabel('seven_day')).toBe('week')
  expect(meter(0)).toBe('▱▱▱▱▱')
  expect(meter(60)).toBe('▰▰▰▱▱')
  expect(meter(100)).toBe('▰▰▰▰▰')
})

test('the bar under the prompt shows model, branch, limits, context and RAM', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...HINT, surface })
    for (const text of ['Opus 5.5', '⎇ main', '5h ', '34%', 'week ', '91%', 'ctx ', '41%', 'ram ', '75%', '? for shortcuts']) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    await ui.unmount()
  }
})

test('/statusbar off gives the line back to the engine; on brings the bar back', async ($, on) => {
  const store = engine(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  const run = (args: string) =>
    $.command.run({ command: 'statusbar', args, origin: { kind: 'composer' } } as never) as Promise<{ text: string }>

  expect((await run('off')).text).toContain('off')
  expect(store.get('enabled')).toBe(false)
  let ui = await $.ui.mount({ ...HINT, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'engine' })).toBeDefined()
  await ui.unmount()

  await run('on')
  ui = await $.ui.mount({ ...HINT, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeDefined()
})
