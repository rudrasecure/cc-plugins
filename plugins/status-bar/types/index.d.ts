// The status-bar mod's contract: what it keeps in $.state.

export interface Limit {
  // `five_hour`, `seven_day`, or a gateway's `spend_limit`.
  kind: string
  percent: number
}

export interface Stats {
  model: string | null
  branch: string | null
  limits: Limit[]
  // Context window used, 0 to 100; null before the first answer.
  context: number | null
  cpu: number | null
  ram: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'status-bar': {
      stats: Stats
      isOn: boolean
    }
  }
}
