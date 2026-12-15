// Pure helpers: read CPU and RAM figures, name the model, draw a meter.

// The CPU counters from /proc/stat's first line: busy and total jiffies.
export type CpuTimes = { busy: number; total: number }

export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split('\n').find(l => l.startsWith('cpu '))
  if (!line) return null
  const n = line.trim().split(/\s+/).slice(1).map(Number)
  if (n.length < 4 || n.some(Number.isNaN)) return null
  // user nice system idle iowait irq softirq steal; idle and iowait are not busy.
  const total = n.slice(0, 8).reduce((a, b) => a + b, 0)
  const idle = (n[3] ?? 0) + (n[4] ?? 0)
  return { busy: total - idle, total }
}

// CPU used between two readings, 0 to 100.
export function cpuPercent(before: CpuTimes, after: CpuTimes): number | null {
  const total = after.total - before.total
  if (total <= 0) return null
  return clamp(((after.busy - before.busy) / total) * 100)
}

// RAM used from /proc/meminfo: everything but MemAvailable.
export function parseMeminfo(text: string): number | null {
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)
    return m ? Number(m[1]) : null
  }
  const total = kb('MemTotal')
  const available = kb('MemAvailable')
  if (!total || available === null) return null
  return clamp(((total - available) / total) * 100)
}

// RAM used on macOS from `vm_stat` and the memory size: active, wired and
// compressed pages, as Activity Monitor counts "Memory Used" near enough.
export function parseVmStat(text: string, memBytes: number): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096)
  const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(text)?.[1] ?? NaN)
  const used = pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor')
  if (!memBytes || Number.isNaN(used)) return null
  return clamp(((used * page) / memBytes) * 100)
}

// CPU on macOS from `ps -A -o %cpu=`: the sum over all cores, per core.
export function parsePsCpu(text: string, cores: number): number | null {
  if (!cores) return null
  const sum = text
    .split('\n')
    .map(l => Number(l.trim().replace(',', '.')))
    .filter(n => !Number.isNaN(n))
    .reduce((a, b) => a + b, 0)
  return clamp(sum / cores)
}

// `claude-opus-5-5` → `Opus 5.5`; `claude-sonnet-5-5[1m]` → `Sonnet 5.5 1M`.
// Anything else is shown as it came.
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id.trim())
  if (!m) return id.trim()
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1)
  const version = m[3] ? `${m[2]}.${m[3]}` : m[2]
  return `${family} ${version}${m[4] ? ' 1M' : ''}`
}

// The short label for a rate-limit window.
export function limitLabel(kind: string): string {
  if (kind === 'five_hour') return '5h'
  if (kind === 'seven_day') return 'week'
  if (kind === 'spend_limit') return 'spend'
  return kind.replace(/_/g, ' ')
}

// A meter of `width` cells, filled to `percent`.
export function meter(percent: number, width = 5): string {
  const full = Math.round((clamp(percent) / 100) * width)
  return '▰'.repeat(full) + '▱'.repeat(width - full)
}

// The theme colour for a fill level: fine, getting high, nearly full.
export function levelColor(percent: number): 'success' | 'warning' | 'error' {
  if (percent >= 85) return 'error'
  if (percent >= 60) return 'warning'
  return 'success'
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)))
}
