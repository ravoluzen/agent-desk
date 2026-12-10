export type DeskStatus =
  | 'running'
  | 'waiting'
  | 'done'
  | 'error'
  | 'denied'

export type DeskEvent = {
  id: string
  tool: string
  summary: string
  at: number
  status: DeskStatus
  agentId?: string
  reason?: string
}

// What a session that loads the desk writes about itself to $.store.
export type DeskSession = {
  sid: string
  label: string
  updatedAt: number
  // Heartbeat: the session is open while this is recent.
  seenAt?: number
  events: DeskEvent[]
}

export type Decision = {
  id: string
  sid: string
  tool: string
  summary: string
  at: number
  verdict?: 'approve' | 'deny'
  reason?: string
}

export type Note = {
  id: string
  sid: string
  at: number
  text: string
  step?: string
  isSent: boolean
}

// A model-written "where it was left" line, shared by every desk through
// $.store so only one desk pays for it. `key` is the transcript state it read.
export type Brief = {
  key: string
  text: string
  pendingAt?: number
}

// What a session is waiting for you to answer: a question it asked with options (AskUserQuestion),
// or a plan for you to approve (ExitPlanMode). Read from its transcript: the call has no result yet.
// `id` is the call's id. A desk can answer it when the session waits on it in $.store (OpenQuestion).
export type Ask = {
  kind: 'question' | 'plan'
  questions: { question: string; options: string[]; multiSelect?: boolean }[]
  id?: string
  isAnswerable?: boolean
}

// A question a session that loads the desk is asking, kept in $.store under `question:<id>` while
// its own dialog is open. Any desk answers it by writing `answers` (question text to the answer,
// several picks comma-joined); whichever answers first, that dialog or a desk, wins.
export type OpenQuestion = {
  id: string
  sid: string
  at: number
  questions: { question: string; options: string[]; multiSelect: boolean }[]
  answers?: Record<string, string>
}

// One session from the last 7 days, merged from its transcript, the desktop
// app's own record of it (if any) and its desk record (if it loads the desk).
export type Card = {
  sid: string
  title: string
  project: string
  cwd: string
  app: string
  lastAt: number
  lastAsk: string
  brief: string
  needsAction: string
  ask?: Ask
  isLive: boolean
  isWorking: boolean
  hasDesk: boolean
  desktopId?: string
  events: DeskEvent[]
}

export type Snapshot = {
  self: string
  cards: Card[]
  pending: Decision[]
  notes: Note[]
  held: string[]
  hidden: Record<string, number>
  // Sessions pinned to the top, with when they were pinned.
  pinned: Record<string, number>
  // The minute it was built, so "3m ago" text redraws as time passes.
  minute: number
}

// How far back the session list reaches: the sessions open now, today's, or the last 3 or 7 days.
export type Range = 'now' | 'today' | '3d' | 'week'

// Per-desk view state: text being typed (the search box is 'search'), which parts of a card are
// open ('log:<sid>', 'note:<sid>', 'msg:<sid>'), and the time filter (absent: the last week).
export type View = {
  drafts: Record<string, string>
  open: Record<string, boolean>
  range?: Range
}

declare module 'claude-code' {
  interface PluginState {
    'agent-desk': {
      snapshot: Shaped<Snapshot>
      view: Shaped<View>
    }
  }
}
