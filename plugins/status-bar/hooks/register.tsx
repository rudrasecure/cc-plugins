import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Limit, Stats } from '../types'
import {
  cpuPercent,
  levelColor,
  limitLabel,
  meter,
  modelName,
  parseMeminfo,
  parseProcStat,
  parsePsCpu,
  parseVmStat,
} from './stats'
import type { CpuTimes } from './stats'

const EMPTY: Stats = { model: null, branch: null, limits: [], context: null, cpu: null, ram: null }
const stats = atom({ plugin: 'status-bar', key: 'stats' } as const, EMPTY)
const isOn = atom({ plugin: 'status-bar', key: 'isOn' } as const, true)

// How often CPU, RAM and the model are read; the branch every BRANCH_EVERY ticks.
const TICK_MS = 2000
const BRANCH_EVERY = 3

// Widths below which the bar drops the meters, then CPU, RAM and context.
const WIDE = 110
const MEDIUM = 72

const COMMAND = { name: 'statusbar', description: 'Status bar under the prompt: /statusbar on or off' }
// Kept in $.store, so it lasts across sessions.
const ENABLED = 'enabled'

let timer: { cancel: () => void } | null = null
let ticks = 0
let os: 'linux' | 'darwin' | 'other' | null = null
let lastCpu: CpuTimes | null = null

// Writes only what changed, so an idle bar does not redraw.
async function patch($: EngineInterface, changes: Partial<Stats>): Promise<void> {
  const now = await read($, stats)
  const next = { ...now, ...changes }
  if (JSON.stringify(next) !== JSON.stringify(now)) await update($, stats, () => next)
}

async function run($: EngineInterface, argv: string[]): Promise<string | null> {
  try {
    const { exitCode, stdout } = await $.process.run(argv, { timeoutMs: 3000 })
    return exitCode === 0 ? stdout : null
  } catch {
    return null
  }
}

async function readBranch($: EngineInterface): Promise<string | null> {
  const name = (await run($, ['git', 'rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  if (!name) return null
  if (name !== 'HEAD') return name
  // Detached: show the short commit instead.
  const sha = (await run($, ['git', 'rev-parse', '--short', 'HEAD']))?.trim()
  return sha ? `@${sha}` : null
}

async function readSystem($: EngineInterface): Promise<Pick<Stats, 'cpu' | 'ram'>> {
  os ??= await (async () => {
    const name = (await run($, ['uname', '-s']))?.trim()
    return name === 'Linux' ? 'linux' : name === 'Darwin' ? 'darwin' : 'other'
  })()

  if (os === 'linux') {
    const text = await run($, ['cat', '/proc/stat', '/proc/meminfo'])
    if (!text) return { cpu: null, ram: null }
    const times = parseProcStat(text)
    const cpu = times && lastCpu ? cpuPercent(lastCpu, times) : null
    lastCpu = times
    return { cpu, ram: parseMeminfo(text) }
  }
  if (os === 'darwin') {
    const [ps, sysctl, vm] = await Promise.all([
      run($, ['ps', '-A', '-o', '%cpu=']),
      run($, ['sysctl', '-n', 'hw.ncpu', 'hw.memsize']),
      run($, ['vm_stat']),
    ])
    const [cores = 0, memBytes = 0] = (sysctl ?? '').trim().split(/\s+/).map(Number)
    return {
      cpu: ps ? parsePsCpu(ps, cores) : null,
      ram: vm ? parseVmStat(vm, memBytes) : null,
    }
  }
  return { cpu: null, ram: null }
}

function limitsOf(rateLimits: readonly { kind: string; percentUsed: number }[]): Limit[] {
  return rateLimits.map(l => ({ kind: l.kind, percent: Math.round(l.percentUsed) }))
}

async function tick($: EngineInterface, isFirst = false): Promise<void> {
  try {
    if (!(await read($, isOn))) return
    const changes: Partial<Stats> = { ...(await readSystem($)), model: modelName(await $.session.model()) }
    if (isFirst || ticks % BRANCH_EVERY === 0) changes.branch = await readBranch($)
    if (isFirst) {
      const usage = await $.session.usage()
      changes.limits = limitsOf(usage.rateLimits)
      changes.context = usage.context.percent ?? null
    }
    ticks++
    await patch($, changes)
  } catch {
    // A failed reading leaves the last figures; the next tick tries again.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    try {
      const enabled = (await $.store.get(ENABLED)) !== false
      await update($, isOn, () => enabled)
      const names = new Set((await $.command.list()).map(c => c.name))
      if (!names.has(COMMAND.name)) await $.command.register(COMMAND)
      await tick($, true)
      timer?.cancel()
      timer = $.clock.every(TICK_MS, () => void tick($))
    } catch {
      // The bar is extra; never break the session start.
    }
    return result
  })

  // The engine says when the limits or the context fill move.
  on('session.measure', async ($, e, next) => {
    try {
      await patch($, { limits: limitsOf(e.rateLimits), context: e.context.percent ?? null })
    } catch {
      // Keep the last figures.
    }
    return next(e)
  })

  // A git checkout or switch shows at once, not on the next branch tick.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    try {
      if (/\bgit\b/.test(e.command)) await patch($, { branch: await readBranch($) })
    } catch {
      // The next tick catches up.
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    timer?.cancel()
    timer = null
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (e.command !== COMMAND.name) return next(e)
    const arg = e.args.trim().toLowerCase()
    if (arg !== 'on' && arg !== 'off') {
      return { text: `Status bar is ${(await read($, isOn)) ? 'on' : 'off'}. Use /statusbar on or /statusbar off.` }
    }
    const enabled = arg === 'on'
    try {
      await $.store.set(ENABLED, enabled)
      await update($, isOn, () => enabled)
      if (enabled) await tick($, true)
      return { text: `Status bar ${arg}.` }
    } catch (err) {
      return { text: `Could not turn the status bar ${arg}: ${(err as Error).message}` }
    }
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    try {
      if (!(await read($, isOn))) return next(e)
      const s = await read($, stats)
      const { Box, Text } = $.ui.resolve(e)
      const columns = e.viewport?.columns ?? WIDE
      const isWide = columns >= WIDE
      const isNarrow = columns < MEDIUM

      const sep = <Text dimColor> │ </Text>
      const gauge = (label: string, percent: number) => (
        <Text>
          <Text dimColor>{label} </Text>
          {isWide && <Text color={levelColor(percent)}>{meter(percent)} </Text>}
          <Text color={isWide ? undefined : levelColor(percent)}>{percent}%</Text>
        </Text>
      )

      const parts = [
        s.model && (
          <Text color="claude" bold>
            {s.model}
          </Text>
        ),
        s.branch && <Text color="suggestion">⎇ {s.branch}</Text>,
        ...s.limits.map(l => gauge(limitLabel(l.kind), l.percent)),
        !isNarrow && s.context !== null && gauge('ctx', s.context),
        !isNarrow && s.cpu !== null && gauge('cpu', s.cpu),
        !isNarrow && s.ram !== null && gauge('ram', s.ram),
      ].filter(Boolean)

      const hint = e.props.hint.trim()
      return (
        <Box flexDirection="column">
          {parts.length > 0 && (
            <Text wrap="truncate">
              {parts.flatMap((part, i) => (i === 0 ? [part] : [sep, part]))}
            </Text>
          )}
          {hint && (
            <Text dimColor wrap="truncate">
              {e.props.tail ? `${hint} ${e.props.tail}` : hint}
            </Text>
          )}
        </Box>
      )
    } catch {
      return next(e)
    }
  })
}
