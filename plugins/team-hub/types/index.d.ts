// The team-hub mod's contract: what it keeps in $.state.

export interface StatusFields {
  project: string
  task: string
  areas: string
  ask_me_about: string
}

export interface IncomingItem {
  id: string
  from: string
  subject: string
  state: 'pending' | 'accepted'
  createdAt: number
  expiresAt: number
  // A draft answer waiting for the member's approval, if any.
  draft: string | null
  draftFlags: string[]
}

export interface OutgoingItem {
  id: string
  to: string
  subject: string
  state: 'pending' | 'accepted' | 'answered' | 'declined' | 'expired'
  at: number | null
  createdAt?: number
  // The Claude Code session that asked, and whether it is running now.
  session?: string | null
  sessionLive?: boolean
  // Set on a consultation: the question it gathers answers for.
  forRequest?: string | null
}

export interface Inbox {
  member: string
  incoming: IncomingItem[]
  outgoing: OutgoingItem[]
  status: (StatusFields & { availability: string; updated_at: number }) | null
}

// The item open for a decision in the pane. `state` is the hub's one-time
// approval for exactly the text shown.
export type OpenItem =
  | { kind: 'review'; id: string; state: string; from: string; subject: string; body: string; flags: string[] }
  | { kind: 'answer'; id: string; state: string; from: string; subject: string; draft: string; flags: string[] }

// This session's automatic status, as the hub stored it: the hub
// takes out secrets and internal details, listed in `removed`.
export interface SessionStatus {
  host: string
  repo: string
  branch: string
  folder: string
  task: string
  areas: string
  ask_me_about: string
  state: 'working' | 'idle'
  removed: string[]
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'team-hub': {
      inbox: Shaped<Inbox | null>
      open: Shaped<OpenItem | null>
      myStatus: Shaped<SessionStatus | null>
      // Questions this session asked whose reply it has not shown yet.
      asked: string[]
      // Teammates' sessions in this repository already pointed out to Claude.
      announced: string[]
      seen: string[]
      problem: string | null
      queued: string[]
      isTurnRunning: boolean
      // /hub status off, for this session only.
      statusOff: boolean
    }
  }
}
