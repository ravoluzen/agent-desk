import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, Space } from 'claude-code'

import type {
  Ask,
  Brief,
  Card,
  Decision,
  DeskEvent,
  DeskSession,
  DeskStatus,
  Note,
  OpenQuestion,
  Range,
  Snapshot,
  View,
} from '../types'

// The desk lists every Claude Code session on this machine from the last 7
// days, read from the transcripts in ~/.claude/projects. Sessions that load
// this mod also write their tool calls and a heartbeat to $.store, which all
// sessions share: that is what makes live activity, holds and decisions work.
const DESK = 'agent-desk'
// The `open` keys of the desk's popovers and text boxes, of which one is open at a time.
const POPOVER_KEY = /^(help|filters|search|note:|msg:|reason:|other:)/
const HOLD_PANE = 'hold-'
const SESSION_KEY = 'session:'
const DECISION_KEY = 'decision:'
const QUESTION_KEY = 'question:'
const BRIEF_KEY = 'brief:'
const NOTES_KEY = 'notes'
const HELD_KEY = 'held'
const HIDDEN_KEY = 'hidden'
const PINNED_KEY = 'pinned'
// Tools that stop a session until you answer: a question with options, or a plan to approve.
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS
const KEEP_MS = 7 * DAY_MS
// Icon buttons draw a 22 by 18 SVG. An SVG is drawn as an image, so it cannot take the theme's text
// colour: a mid grey reads on light and dark alike.
const ICON_GREY = '#767676'
const icon = (body: string) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 22 18'>${body}</svg>`
// Two overlapping sheets, the usual copy mark: copies a session's full ID.
const COPY_ICON = icon(
  `<path d='M9 11.5H7A1.5 1.5 0 0 1 5.5 10V4.5A1.5 1.5 0 0 1 7 3h4.5A1.5 1.5 0 0 1 13 4.5V6' fill='none' stroke='${ICON_GREY}' stroke-width='1.4' stroke-linecap='round'/>` +
    `<rect x='9' y='6' width='7.5' height='8.5' rx='1.5' fill='none' stroke='${ICON_GREY}' stroke-width='1.4'/>`,
)
// The time filters, in order. `earlier` heads the sessions not working or waiting on you.
type RangeOption = { key: Range; label: string; phrase: string; earlier: string }
const WEEK: RangeOption = { key: 'week', label: 'Last week', phrase: 'active in the last week', earlier: 'EARLIER THIS WEEK' }
const RANGES: RangeOption[] = [
  { key: 'now', label: 'Active now', phrase: 'open now', earlier: 'OPEN · IDLE' },
  { key: 'today', label: 'Today', phrase: 'active today', earlier: 'EARLIER TODAY' },
  { key: '3d', label: 'Last 3 days', phrase: 'active in the last 3 days', earlier: 'EARLIER · LAST 3 DAYS' },
  WEEK,
]
const POLL_MS = 1500
const SCAN_MS = 15 * 1000
const BEAT_MS = 30 * 1000
const LIVE_MS = 90 * 1000
const WORKING_MS = 45 * 1000
const BRIEF_RETRY_MS = 5 * MINUTE_MS
const TAIL_BYTES = 512 * 1024
const BRIEFS_PER_SCAN = 2
const EVENTS_KEPT = 40
const EVENTS_SHOWN = 10
const NOTES_KEPT = 300
// ponytail: fixed list of tools that change things; widen it if a hold should also stop MCP writes.
const GATED = new Set(['Bash', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

const COLOUR: Record<DeskStatus, string> = {
  running: 'claude',
  waiting: 'permission',
  done: 'success',
  error: 'error',
  denied: 'warning',
}
const MARK: Record<DeskStatus, string> = {
  running: '▸',
  waiting: '‖',
  done: '✓',
  error: '✗',
  denied: '⊘',
}

// Background tints, 8-digit hex: translucent, so one value reads on light and dark themes.
const TINT = {
  card: '#80808012',
  cardHover: '#8080801c',
  neutral: '#80808024',
  button: '#8080801c',
  buttonHover: '#8080802c',
  permission: '#5769f71f',
  warning: '#e0a8221f',
}
type Tone = keyof typeof TINT
// On the desktop the card a text field is open for, in the colour of the field's heading, stronger.
const TYPING_TINT = { note: '#e0a82238', msg: '#48968c38', permission: '#5769f738' }

const EMPTY: Snapshot = {
  self: '',
  cards: [],
  pending: [],
  notes: [],
  held: [],
  hidden: {},
  pinned: {},
  minute: 0,
}
const snapshot = atom({ plugin: 'agent-desk', key: 'snapshot' } as const, EMPTY, {
  shape: 'snapshot-3',
})
const view = atom(
  { plugin: 'agent-desk', key: 'view' } as const,
  { drafts: {}, open: {} } as View,
  { shape: 'view-1' },
)

type Dollar = EngineInterface
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

// What the tail of one transcript says about its session.
type Transcript = {
  sid: string
  mtime: number
  cwd: string
  entrypoint: string
  title: string
  lastAsk: string
  lastReply: string
  replyKey: string
  context: string
  ask?: Ask
}

// The desktop app's own record of a session: its title and its post-turn status.
type DesktopRecord = {
  desktopId: string
  title: string
  status: string
  needsAction: string
  isArchived: boolean
}

let lastDrawn = ''
let label = ''
let home = ''
let platform = ''
let editor = ''
let isBusy = false
let isBriefing = false
let lastScan = 0
let lastBeat = 0
const transcripts = new Map<string, Transcript>()
// Questions this desk has seen waiting in $.store. Once one leaves the store it was answered, though the
// session's transcript, read every SCAN_MS, may still show it as open.
const seenQuestions = new Set<string>()
// The desktop app keeps the element holding focus in view whenever the desk redraws, so a clicked
// button pulled the pane back to it as session updates redrew the desk while you scrolled away. When
// you scroll, that element is drawn under a new key: it leaves the tree and focus goes with it.
// A text field never drops: losing one threw you out of it and sent the pane to the top. Instead the
// desk's own updates wait while a field has focus, so nothing redraws to pull the pane back to it.
// ponytail: a field left focused holds updates for FIELD_HOLD_MS at most, then they resume.
const FIELD_HOLD_MS = 2 * MINUTE_MS
let focusedKey: string | undefined
let focusedAt = 0
const isFieldHeld = (now: number) =>
  focusedKey !== undefined && fieldKeys.has(focusedKey) && now - focusedAt < FIELD_HOLD_MS
const focusDrops = new Map<string, number>()
const focusKey = (key: string) => {
  const n = focusDrops.get(key)
  return n === undefined ? key : `${key}~${n}`
}
const fieldKeys = new Set<string>()
const fieldKey = (key: string) => {
  fieldKeys.add(key)
  return focusKey(key)
}
// Whenever focus is lost, the app hands it to an element drawn with autoFocus and pulls the pane to it,
// so a button dropping on scroll sent you back to an open note. A field is drawn with autoFocus only
// just after it opens, until anything in the desk takes focus or scrolls.
// On the desktop a text field drawn among the cards sent the pane to the top. So there the desk's one
// text field floats over the cards at the top of the view (typingSlot), following the scroll, and the
// button that opened it gets focus back before it closes.
let autoFocusKey: string | undefined
const desktopFiles = new Map<string, { mtime: number; record: DesktopRecord; cliIds: string[] }>()

// Read-modify-write that survives other sessions writing the same key.
// Resolves whether this call wrote.
async function change<T>(
  $: Dollar,
  key: string,
  fn: (value: T | undefined) => T | undefined,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const got = (await $.store.get(key, { isVersioned: true })) as
      | { value: T | undefined; version: number }
      | undefined
    const value = fn(got?.value)
    if (value === undefined) return false
    // An engine without versioned reads answers undefined: write plainly there.
    if (got === undefined) {
      await $.store.set(key, value as never)

      return true
    }
    const { isSet } = await $.store.set(key, value as never, { ifVersion: got.version })
    if (isSet) return true
  }

  return false
}

function summarise(e: unknown): string {
  const input = e as Record<string, unknown>
  const pick =
    input.command ??
    input.file_path ??
    input.notebook_path ??
    input.pattern ??
    input.url ??
    input.query ??
    input.description ??
    input.prompt ??
    ''

  return typeof pick === 'string' ? pick.replace(/\s+/g, ' ').slice(0, 120) : ''
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/[*`#>_]+/g, '').replace(/\s+/g, ' ').trim()

  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`

  return `${Math.round(s / 86400)}d ago`
}

function appName(entrypoint: string): string | undefined {
  if (entrypoint === 'claude-desktop') return 'Desktop app'
  if (entrypoint === 'claude-vscode') return editor
  if (entrypoint === 'cli') return 'Terminal'
  // Scripted and SDK runs (`claude -p`) are not sessions anyone comes back to;
  // '' is a transcript too new to say which it is yet.
  if (entrypoint === '' || entrypoint.startsWith('sdk')) return undefined

  return entrypoint
}

// The words a person or the agent wrote in a row; '' for tool traffic and for
// harness-wrapped rows (<command-name>, <system-reminder>, notifications).
function textOf(row: Row): string {
  if (row.type !== 'user' && row.type !== 'assistant') return ''
  if (row.isMeta === true || row.isSidechain === true) return ''
  const content = row.message?.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((b: Row) => b?.type === 'text' && typeof b.text === 'string')
            .map((b: Row) => b.text as string)
            .join('\n')
        : ''
  const clean = text.trim()

  return clean.startsWith('<') ? '' : clean
}

// The questions of an AskUserQuestion call, as the desk shows them. The question text stays whole:
// an answer is keyed by it.
function questionsOf(input: Row | undefined): OpenQuestion['questions'] {
  const questions: Row[] = Array.isArray(input?.questions) ? input.questions : []

  return questions.map(q => ({
    question: String(q?.question ?? ''),
    options: (Array.isArray(q?.options) ? (q.options as Row[]) : [])
      .map(o => oneLine(String(o?.label ?? ''), 80))
      .filter(label => label !== ''),
    multiSelect: q?.multiSelect === true,
  }))
}

function askOf(use: Row): Ask {
  const id = String(use.id)
  if (use.name !== 'AskUserQuestion') return { kind: 'plan', questions: [], id }

  return { kind: 'question', questions: questionsOf(use.input), id }
}

function parseTail(sid: string, mtime: number, text: string, isCut: boolean, before?: Transcript): Transcript {
  const lines = text.split('\n')
  if (isCut) lines.shift()
  const found: Transcript = {
    sid,
    mtime,
    cwd: before?.cwd ?? '',
    entrypoint: before?.entrypoint ?? '',
    title: '',
    lastAsk: before?.lastAsk ?? '',
    lastReply: '',
    replyKey: '',
    context: '',
  }
  let aiTitle = ''
  let customTitle = ''
  let pendingAsk: Ask | undefined
  const turns: string[] = []
  for (const line of lines) {
    if (line === '') continue
    let row: Row
    try {
      row = JSON.parse(line) as Row
    } catch {
      continue
    }
    if (typeof row.cwd === 'string') found.cwd = row.cwd
    if (typeof row.entrypoint === 'string') found.entrypoint = row.entrypoint
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') aiTitle = row.aiTitle
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') customTitle = row.customTitle
    if (row.type === 'last-prompt' && typeof row.lastPrompt === 'string') found.lastAsk = row.lastPrompt
    const words = textOf(row)
    // A question or plan stays open until its call gets a result, or you write something after it.
    // ponytail: a session closed while asking keeps showing the question until it leaves the week.
    if (row.type === 'user' && words !== '') pendingAsk = undefined
    if (row.isSidechain !== true && Array.isArray(row.message?.content)) {
      for (const block of row.message.content as Row[]) {
        if (block?.type === 'tool_result' && block.tool_use_id === pendingAsk?.id) pendingAsk = undefined
        if (block?.type === 'tool_use' && ASK_TOOLS.has(String(block.name))) pendingAsk = askOf(block)
      }
    }
    if (words === '') continue
    if (row.type === 'user') {
      found.lastAsk = words
      turns.push(`USER: ${words.slice(0, 800)}`)
    } else {
      found.lastReply = words
      found.replyKey = String(row.uuid ?? '')
      turns.push(`AGENT: ${words.slice(0, 1200)}`)
    }
  }
  found.title = customTitle || aiTitle || (before?.title ?? '')
  found.context = turns.slice(-6).join('\n\n').slice(-6000)
  found.ask = pendingAsk

  return found
}

async function scanTranscripts($: Dollar, now: number): Promise<void> {
  const root = (await $.session.info()).configRoot ?? `${home}/.claude`
  const projects = `${root}/projects`
  if ((await $.fs.exists(projects)) === false) return
  const seen = new Set<string>()
  for (const dir of await $.fs.list(projects)) {
    if (dir.kind !== 'dir') continue
    for (const file of await $.fs.list(`${projects}/${dir.name}`)) {
      if (file.kind !== 'file' || file.name.endsWith('.jsonl') === false) continue
      if (file.mtimeMs < now - KEEP_MS) continue
      const path = `${projects}/${dir.name}/${file.name}`
      seen.add(path)
      const before = transcripts.get(path)
      if (before?.mtime === file.mtimeMs) continue
      const offset = Math.max(0, file.size - TAIL_BYTES)
      const text = await $.fs.read(path, { offset, length: TAIL_BYTES })
      transcripts.set(path, parseTail(file.name.slice(0, -'.jsonl'.length), file.mtimeMs, text, offset > 0, before))
    }
  }
  for (const path of [...transcripts.keys()]) {
    if (seen.has(path) === false) transcripts.delete(path)
  }
}

// ponytail: reads the desktop app's private session files for titles and its
// post-turn status; if the app changes that format, cards fall back to the
// transcript's own title and the model-written summary.
async function scanDesktop($: Dollar): Promise<void> {
  let base = `${home}/Library/Application Support/Claude/claude-code-sessions`
  if (platform === 'windows') {
    // ponytail: %APPDATA%\Claude is a guess at the desktop app's folder on Windows that nobody has checked;
    // where it is wrong, cards show the transcript's own title.
    const appData = (await $.env.get('APPDATA')) || ''
    base = appData === '' ? '' : `${appData}/Claude/claude-code-sessions`
  } else if (platform !== 'macos') {
    return
  }
  if (base === '' || (await $.fs.exists(base)) === false) return
  const seen = new Set<string>()
  for (const account of await $.fs.list(base)) {
    if (account.kind !== 'dir') continue
    for (const org of await $.fs.list(`${base}/${account.name}`)) {
      if (org.kind !== 'dir') continue
      for (const file of await $.fs.list(`${base}/${account.name}/${org.name}`)) {
        if (file.kind !== 'file' || file.name.startsWith('local_') === false) continue
        const path = `${base}/${account.name}/${org.name}/${file.name}`
        seen.add(path)
        if (desktopFiles.get(path)?.mtime === file.mtimeMs) continue
        try {
          const d = JSON.parse(await $.fs.read(path)) as Row
          desktopFiles.set(path, {
            mtime: file.mtimeMs,
            cliIds: [d.cliSessionId, d.lastAssistantCliSessionId].filter(
              (id): id is string => typeof id === 'string',
            ),
            record: {
              desktopId: String(d.sessionId ?? ''),
              title: typeof d.title === 'string' ? d.title : '',
              status: String(d.postTurnSummary?.status_detail ?? ''),
              needsAction: String(d.postTurnSummary?.needs_action ?? ''),
              isArchived: d.isArchived === true,
            },
          })
        } catch {
          continue
        }
      }
    }
  }
  for (const path of [...desktopFiles.keys()]) {
    if (seen.has(path) === false) desktopFiles.delete(path)
  }
}

async function sessionLabel($: Dollar, sid: string): Promise<string> {
  if (label === '') {
    const cwd = await $.session.cwd()
    label = `${cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd} · ${sid.slice(0, 6)}`
  }

  return label
}

async function recordEvent($: Dollar, sid: string, event: DeskEvent): Promise<void> {
  const name = await sessionLabel($, sid)
  const now = await $.clock.now()
  await change<DeskSession>($, SESSION_KEY + sid, s => ({
    sid,
    label: name,
    updatedAt: now,
    seenAt: now,
    events: [...(s?.events ?? []).filter(one => one.id !== event.id), event].slice(-EVENTS_KEPT),
  }))
}

async function patchEvent($: Dollar, sid: string, id: string, fields: Partial<DeskEvent>): Promise<void> {
  const now = await $.clock.now()
  await change<DeskSession>($, SESSION_KEY + sid, s =>
    s === undefined
      ? undefined
      : {
          ...s,
          updatedAt: now,
          events: s.events.map(one => (one.id === id ? { ...one, ...fields } : one)),
        },
  )
}

async function beat($: Dollar, seenAt: number): Promise<void> {
  const sid = await $.session.id()
  const name = await sessionLabel($, sid)
  const now = await $.clock.now()
  await change<DeskSession>($, SESSION_KEY + sid, s => ({
    sid,
    label: name,
    updatedAt: s?.updatedAt ?? now,
    seenAt,
    events: s?.events ?? [],
  }))
}

// Writes a one-line "where it was left" for idle sessions whose last reply has
// no summary yet. A claim in $.store keeps two desks from writing the same one.
async function writeBriefs($: Dollar, cards: Card[], briefs: Record<string, Brief>): Promise<void> {
  const now = await $.clock.now()
  const bySid = new Map([...transcripts.values()].map(t => [t.sid, t]))
  const due = cards
    .filter(c => {
      const t = bySid.get(c.sid)
      const b = briefs[c.sid]

      return (
        t !== undefined &&
        t.replyKey !== '' &&
        c.isWorking === false &&
        b?.key !== t.replyKey &&
        (b?.pendingAt ?? 0) < now - BRIEF_RETRY_MS
      )
    })
    .slice(0, BRIEFS_PER_SCAN)
  for (const c of due) {
    const t = bySid.get(c.sid)
    if (t === undefined) continue
    const isClaimed = await change<Brief>($, BRIEF_KEY + c.sid, cur =>
      cur?.key === t.replyKey || (cur?.pendingAt ?? 0) >= now - BRIEF_RETRY_MS
        ? undefined
        : { key: cur?.key ?? '', text: cur?.text ?? '', pendingAt: now },
    )
    if (isClaimed === false) continue
    const reply = await $.model.complete({
      model: 'haiku',
      maxTokens: 120,
      system: 'You write one-line status notes for a developer dashboard that lists their coding-agent sessions.',
      prompt:
        `Session: ${c.title}\nProject: ${c.project}\n\nThe end of the conversation, oldest first:\n\n${t.context}\n\n` +
        'In at most 30 words, say where this work was left: what got done, and what is still open or waiting on the user. ' +
        'Plain text, no preamble, no quotes.',
    })
    const text = reply.isAnswered ? oneLine(reply.text, 240) : ''
    await $.store.set(BRIEF_KEY + c.sid, { key: t.replyKey, text } as never)
  }
}

async function refresh($: Dollar): Promise<void> {
  if (isBusy) return
  isBusy = true
  try {
    const self = await $.session.id()
    const now = await $.clock.now()
    if (now - lastBeat > BEAT_MS) {
      lastBeat = now
      await beat($, now)
    }
    if (now - lastScan > SCAN_MS) {
      lastScan = now
      await scanTranscripts($, now)
      await scanDesktop($)
    }

    const desks = new Map<string, DeskSession>()
    const pending: Decision[] = []
    const asking = new Map<string, OpenQuestion>()
    const briefs: Record<string, Brief> = {}
    for (const key of await $.store.keys()) {
      if (key.startsWith(SESSION_KEY)) {
        const s = (await $.store.get(key)) as DeskSession | undefined
        if (s === undefined) continue
        if (s.sid !== self && now - Math.max(s.updatedAt, s.seenAt ?? 0) > KEEP_MS) {
          await $.store.delete(key)
          continue
        }
        desks.set(s.sid, s)
      } else if (key.startsWith(DECISION_KEY)) {
        const d = (await $.store.get(key)) as Decision | undefined
        if (d === undefined) continue
        if (now - d.at > DAY_MS) {
          await $.store.delete(key)
          continue
        }
        if (d.verdict === undefined) pending.push(d)
      } else if (key.startsWith(QUESTION_KEY)) {
        const q = (await $.store.get(key)) as OpenQuestion | undefined
        if (q === undefined) continue
        // The asking session deletes it once answered; one left behind by a session that died goes too.
        if (now - q.at > DAY_MS) {
          await $.store.delete(key)
          continue
        }
        seenQuestions.add(q.id)
        if (q.answers === undefined) asking.set(q.sid, q)
      } else if (key.startsWith(BRIEF_KEY)) {
        const b = (await $.store.get(key)) as Brief | undefined
        if (b !== undefined) briefs[key.slice(BRIEF_KEY.length)] = b
      }
    }

    const desktop = new Map<string, DesktopRecord>()
    for (const { record, cliIds } of desktopFiles.values()) {
      for (const id of cliIds) desktop.set(id, record)
    }

    // A question waiting in the store is answered here; one a transcript shows is read-only, unless the
    // store had it once (it was answered since).
    const askFor = (sid: string, ask?: Ask): Ask | undefined => {
      const q = asking.get(sid)
      if (q !== undefined) return { kind: 'question', questions: q.questions, id: q.id, isAnswerable: true }

      return ask?.id !== undefined && seenQuestions.has(ask.id) ? undefined : ask
    }
    const cards: Card[] = []
    const listed = new Set<string>()
    for (const t of transcripts.values()) {
      const app = appName(t.entrypoint)
      const d = desktop.get(t.sid)
      if (app === undefined || d?.isArchived === true) continue
      if (t.lastAsk === '' && t.title === '' && d === undefined) continue
      const desk = desks.get(t.sid)
      const last = desk?.events.at(-1)
      const b = briefs[t.sid]
      listed.add(t.sid)
      cards.push({
        sid: t.sid,
        title: oneLine(d?.title || t.title || t.lastAsk || 'Untitled session', 90),
        project: t.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? '',
        cwd: t.cwd,
        app,
        lastAt: Math.max(t.mtime, desk?.updatedAt ?? 0),
        lastAsk: oneLine(t.lastAsk, 200),
        brief: d?.status || b?.text || oneLine(t.lastReply, 240),
        needsAction: d?.needsAction ?? '',
        ask: askFor(t.sid, t.ask),
        isLive: t.sid === self || (desk?.seenAt ?? 0) > now - LIVE_MS,
        isWorking: now - t.mtime < WORKING_MS || last?.status === 'running' || last?.status === 'waiting',
        hasDesk: desk !== undefined,
        desktopId: d?.desktopId || undefined,
        events: desk?.events ?? [],
      })
    }
    // A session that reports to the desk but whose transcript is not on this
    // machine's disk (another config dir) still gets a card. One that never ran a tool is skipped: the
    // desktop app starts spare sessions in the background, each loads the desk, and most are retired
    // unused, with nothing to resume or open. This session keeps its card.
    for (const desk of desks.values()) {
      if (listed.has(desk.sid)) continue
      if (desk.events.length === 0 && desk.sid !== self) continue
      const last = desk.events.at(-1)
      cards.push({
        sid: desk.sid,
        title: desk.label,
        project: desk.label.split(' · ')[0] ?? '',
        cwd: '',
        app: '',
        lastAt: desk.updatedAt,
        lastAsk: '',
        brief: '',
        needsAction: '',
        ask: askFor(desk.sid),
        isLive: desk.sid === self || (desk.seenAt ?? 0) > now - LIVE_MS,
        isWorking: last?.status === 'running' || last?.status === 'waiting',
        hasDesk: true,
        events: desk.events,
      })
    }
    cards.sort((a, b) => b.lastAt - a.lastAt)

    // Briefs for sessions that fell out of the week go with them.
    for (const sid of Object.keys(briefs)) {
      if (transcripts.size > 0 && cards.some(c => c.sid === sid) === false) {
        await $.store.delete(BRIEF_KEY + sid)
      }
    }
    const hidden = ((await $.store.get(HIDDEN_KEY)) as Record<string, number> | undefined) ?? {}
    if (isBriefing === false) {
      isBriefing = true
      // Desktop-app sessions already carry the app's own status line.
      const visible = cards.filter(c => (hidden[c.sid] ?? 0) < c.lastAt && (desktop.get(c.sid)?.status ?? '') === '')
      void writeBriefs($, visible, briefs)
        .catch(() => undefined)
        .finally(() => {
          isBriefing = false
        })
    }

    const next: Snapshot = {
      self,
      cards,
      pending,
      notes: ((await $.store.get(NOTES_KEY)) as Note[] | undefined) ?? [],
      held: ((await $.store.get(HELD_KEY)) as string[] | undefined) ?? [],
      hidden,
      pinned: ((await $.store.get(PINNED_KEY)) as Record<string, number> | undefined) ?? {},
      minute: Math.floor(now / MINUTE_MS),
    }
    const json = JSON.stringify(next)
    if (json !== lastDrawn) {
      lastDrawn = json
      await update($, snapshot, () => next)
    }
  } finally {
    isBusy = false
  }
}

// Parks a held call: a pane in this session waits (no hook budget runs while
// it is open) and a timer closes it once any desk writes a verdict.
async function awaitDecision($: Dollar, request: Decision): Promise<Decision> {
  const key = DECISION_KEY + request.id
  const pane = HOLD_PANE + request.id
  await $.store.set(key, request as never)
  const ticker = $.clock.every(1000, () => {
    void ($.store.get(key) as Promise<Decision | undefined>).then(answer =>
      answer?.verdict === undefined ? undefined : $.ui.close({ id: pane, value: answer as never }),
    )
  })
  try {
    const closed = await $.ui.open({ id: pane, title: 'Agent desk: decision needed', wait: true })
    if (closed.isPlaced === false) {
      return { ...request, verdict: 'deny', reason: 'this session is on hold and no pane could ask the user' }
    }
    const answer = closed.value as Decision | undefined

    return answer?.verdict === undefined
      ? { ...request, verdict: 'deny', reason: 'the decision pane was closed without an answer' }
      : answer
  } catch (error) {
    // A hold fails closed: the user asked for this session to wait.
    return {
      ...request,
      verdict: 'deny',
      reason: `on hold, and the desk could not ask the user (${String(error).slice(0, 120)})`,
    }
  } finally {
    ticker.cancel()
    await $.store.delete(key)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Windows often sets USERPROFILE and no HOME.
    home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    platform = (await $.session.info()).platform ?? ''
    // ponytail: the VS Code extension's transcripts do not say which editor ran them; Cursor wins when it is installed.
    editor = (await $.fs.exists(`${home}/.cursor/extensions`)) ? 'Cursor' : 'VS Code'
    lastBeat = await $.clock.now()
    await beat($, lastBeat)
    await $.command.register({
      name: 'agent-desk',
      description: 'Open the agent desk: your sessions from the last 7 days, where each was left, notes and holds',
    })
    $.clock.every(POLL_MS, async () => {
      if (isFieldHeld(await $.clock.now()) === false) await refresh($)
    })
    // With no surface attached yet (the VS Code and Cursor extension attach after the session starts),
    // opening logged a no-surface line in the transcript; session.attach opens it instead.
    if ((await $.session.surfaces()).length > 0) void $.ui.open({ id: DESK, title: 'Agent desk' })

    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    void $.ui.open({ id: DESK, title: 'Agent desk' })

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // Shows the card as closed at once instead of after the heartbeat lapses.
    await beat($, 0)

    return next(e)
  })

  on('command.run', { command: 'agent-desk' }, async $ => {
    await $.ui.open({ id: DESK, title: 'Agent desk' })
    await refresh($)

    return { text: 'Agent desk opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const sid = await $.session.id()
    const event: DeskEvent = {
      id: e.tool_use_id,
      tool: String(e.tool),
      summary: summarise(e),
      at: await $.clock.now(),
      status: 'running',
      agentId: e.agentId,
    }
    const held = ((await $.store.get(HELD_KEY)) as string[] | undefined) ?? []
    const isHeld = GATED.has(event.tool) && held.includes(sid)
    await recordEvent($, sid, isHeld ? { ...event, status: 'waiting' } : event)

    if (isHeld) {
      const decision = await awaitDecision($, {
        id: event.id,
        sid,
        tool: event.tool,
        summary: event.summary,
        at: event.at,
      })
      const reason = decision.reason ?? ''
      if (decision.verdict !== 'approve') {
        await patchEvent($, sid, event.id, { status: 'denied', reason })

        return {
          deny: reason === '' ? 'Denied from the agent desk.' : `Denied from the agent desk: ${reason}`,
        }
      }
      await patchEvent($, sid, event.id, { status: 'running', reason })
    }

    // A question waits on this session's own dialog and on every desk at once: the first to answer wins,
    // and the dialog is dropped when a desk was first (the hook settles before what it called).
    if (e.tool === 'AskUserQuestion') {
      const key = QUESTION_KEY + event.id
      const open: OpenQuestion = { id: event.id, sid, at: event.at, questions: questionsOf(e as unknown as Row) }
      await $.store.set(key, open as never)
      let ticker: { cancel: () => void } | undefined
      const fromDesk = new Promise<Record<string, string>>(resolve => {
        ticker = $.clock.every(1000, () => {
          void ($.store.get(key) as Promise<OpenQuestion | undefined>).then(q => (q?.answers === undefined ? undefined : resolve(q.answers)))
        })
      })
      try {
        const first = await Promise.race([next(e).then(ran => ({ ran })), fromDesk.then(answers => ({ answers }))])
        if ('answers' in first) {
          await patchEvent($, sid, event.id, { status: 'done' })

          return { result: { questions: e.questions, answers: first.answers } }
        }
        const status: DeskStatus = first.ran.deny !== undefined ? 'denied' : first.ran.isError === true ? 'error' : 'done'
        await patchEvent($, sid, event.id, { status })

        return first.ran
      } finally {
        ticker?.cancel()
        await $.store.delete(key)
      }
    }

    const ran = await next(e)
    const status: DeskStatus = ran.deny !== undefined ? 'denied' : ran.isError === true ? 'error' : 'done'
    await patchEvent($, sid, event.id, { status })

    return ran
  })
    // ponytail: fails open, so a broken desk never blocks an agent; a held call whose wait throws runs.
    .catch(($, e, next) => next(e))

  on('ui.focus', { requestId: DESK }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      focusedKey = e.element?.replace(/~\d+$/, '')
      focusedAt = await $.clock.now()
      autoFocusKey = undefined
    }
    return result
  })
  // Decision (product): a click on a card's background still pulls the pane back to the top as you
  // scroll. The pane's own body takes focus there, out of the desk's reach. The author chose to leave it.
  on('ui.scroll', { requestId: DESK }, ($, e, next) => {
    autoFocusKey = undefined
    if (focusedKey !== undefined && fieldKeys.has(focusedKey) === false) {
      focusDrops.set(focusedKey, (focusDrops.get(focusedKey) ?? 0) + 1)
      focusedKey = undefined
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    const isDesk = e.requestId === DESK
    const isHold = e.requestId.startsWith(HOLD_PANE)
    if (isDesk === false && isHold === false) return next(e)

    const elements = $.ui.resolve(e)
    const { Box, Text, Button, Input } = elements
    // The terminal draws no SVG: its icon buttons show their label.
    const Svg = 'Svg' in elements ? elements.Svg : undefined
    const snap = await read($, snapshot)
    const v = await read($, view)
    const now = await $.clock.now()

    const setDraft = (key: string, value: string) =>
      update($, view, cur => ({ ...cur, drafts: { ...cur.drafts, [key]: value } }))
    const toggle = (key: string) =>
      update($, view, cur => ({ ...cur, open: { ...cur.open, [key]: cur.open[key] !== true } }))
    const close = (key: string) =>
      update($, view, cur => ({ ...cur, open: { ...cur.open, [key]: false } }))
    // An element that holds focus as it goes (the field, or the Save or Cancel you clicked) sent the pane
    // to the top: the app hands focus on and scrolls to wherever it lands. So on the desktop focus first
    // goes back to the button that opened the field, and only then does the field go.
    const closePopover = async (key: string) => {
      if (isPopover) {
        const opener = key === 'search' ? 'search-btn' : key.replace(/^(note|msg|reason|other):/, '$1-btn:')
        await $.ui.focus({ requestId: DESK, key: focusKey(opener) }).catch(() => undefined)
      }
      await close(key)
    }
    const draftOf = async (key: string) => ((await read($, view)).drafts[key] ?? '').trim()

    const decide = async (d: Decision, verdict: 'approve' | 'deny') => {
      const reason = await draftOf('reason:' + d.id)
      await change<Decision>($, DECISION_KEY + d.id, cur => (cur === undefined ? undefined : { ...cur, verdict, reason }))
      await setDraft('reason:' + d.id, '')
      await refresh($)
    }

    const toggleHold = async (sid: string) => {
      await change<string[]>($, HELD_KEY, list =>
        (list ?? []).includes(sid) ? (list ?? []).filter(one => one !== sid) : [...(list ?? []), sid],
      )
      await refresh($)
    }

    // A pin is shared by every desk, like Hide, and stays until it is taken off.
    const togglePin = async (sid: string) => {
      const at = await $.clock.now()
      await change<Record<string, number>>($, PINNED_KEY, cur => {
        const rest = { ...(cur ?? {}) }
        if (rest[sid] === undefined) return { ...rest, [sid]: at }
        delete rest[sid]

        return rest
      })
      await refresh($)
    }

    const setHidden = async (sid: string, isHidden: boolean) => {
      const at = await $.clock.now()
      await change<Record<string, number>>($, HIDDEN_KEY, cur => {
        const rest = { ...(cur ?? {}) }
        delete rest[sid]
        // Entries older than the week can never match a card again.
        for (const [id, when] of Object.entries(rest)) if (when < at - KEEP_MS) delete rest[id]

        return isHidden ? { ...rest, [sid]: at } : rest
      })
      await refresh($)
    }

    const addNote = async (c: Card) => {
      const key = 'note:' + c.sid
      const text = await draftOf(key)
      if (text === '') return
      const note: Note = { id: crypto.randomUUID(), sid: c.sid, at: await $.clock.now(), text, isSent: false }
      await change<Note[]>($, NOTES_KEY, list => [...(list ?? []), note].slice(-NOTES_KEPT))
      await setDraft(key, '')
      await closePopover(key)
      await refresh($)
    }

    const doneNote = async (id: string) => {
      await change<Note[]>($, NOTES_KEY, list => (list ?? []).filter(n => n.id !== id))
      await refresh($)
    }

    const sendMessage = async (c: Card) => {
      const key = 'msg:' + c.sid
      const text = await draftOf(key)
      if (text === '') return
      const sent = await $.session.send({
        to: { sessionId: c.sid },
        text: `Message from the user, sent from their agent desk: ${text}`,
      })
      if (sent.isDelivered === false) {
        $.ui.toast(`Not delivered to “${c.title}”: ${sent.reason}`)

        return
      }
      const note: Note = { id: crypto.randomUUID(), sid: c.sid, at: await $.clock.now(), text, isSent: true }
      await change<Note[]>($, NOTES_KEY, list => [...(list ?? []), note].slice(-NOTES_KEPT))
      await setDraft(key, '')
      await closePopover(key)
      $.ui.toast(`Sent to “${c.title}”`)
      await refresh($)
    }

    const openInApp = async (c: Card) => {
      const url = `claude://claude.ai/epitaxy/${c.desktopId}`
      // `start` takes its first quoted argument as the window title, hence the empty one.
      const argv = platform === 'macos' ? ['open', url] : platform === 'windows' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
      const run = await $.process.run(argv)
      if (run.exitCode !== 0) $.ui.toast('Could not open it in the desktop app')
    }

    // PowerShell on Windows, its default shell; a POSIX shell elsewhere.
    const resumeCommand = (c: Card) =>
      platform === 'windows'
        ? `Set-Location -LiteralPath '${c.cwd.replace(/'/g, `''`)}'; claude --resume ${c.sid}`
        : `cd '${c.cwd.replace(/'/g, `'\\''`)}' && claude --resume ${c.sid}`

    // Opens a closed terminal session in a new Terminal window. Terminal runs a `.command` file it is
    // handed, so this needs no permission to control Terminal, as a script telling it to would.
    // ponytail: macOS Terminal.app only; where that fails it copies the command instead.
    const resumeInTerminal = async (c: Card, surface: Parameters<typeof $.ui.copy>[0]['surface']) => {
      try {
        const file = `${(await $.process.hookEnv()).CLAUDE_PLUGIN_DATA}/resume-${c.sid}.command`
        await $.fs.write(file, `#!/bin/sh\n${resumeCommand(c)}\n`)
        const chmod = await $.process.run(['chmod', '+x', file])
        const run = chmod.exitCode === 0 ? await $.process.run(['open', '-a', 'Terminal', file]) : chmod
        if (run.exitCode === 0) {
          $.ui.toast(`Resuming “${c.title}” in Terminal`)

          return
        }
      } catch {
        // Falls through to copying the command.
      }
      await copyResume(c, surface)
    }

    const copyResume = (c: Card, surface: Parameters<typeof $.ui.copy>[0]['surface']) =>
      copyText(resumeCommand(c), surface, `Resume command copied. Paste it in ${platform === 'windows' ? 'PowerShell' : 'a terminal'}.`)

    // Where nothing can copy, the toast shows the text itself to copy by hand.
    const copyText = async (text: string, surface: Parameters<typeof $.ui.copy>[0]['surface'], done: string) => {
      const copied = await $.ui.copy({ text, surface })
      if (copied.isCopied === false) {
        const clipboard = platform === 'macos' ? 'pbcopy' : platform === 'windows' ? 'clip' : ''
        const run = clipboard === '' ? undefined : await $.process.run([clipboard], { stdin: text })
        if (run?.exitCode !== 0) {
          $.ui.toast(text)

          return
        }
      }
      $.ui.toast(done)
    }

    const titleOf = (sid: string) => snap.cards.find(c => c.sid === sid)?.title ?? sid.slice(0, 8)

    // Translucent tints read on light and dark themes alike; the terminal blends no alpha, so it gets none.
    const isTerminal = e.surface === 'terminal'
    // A Button may hold only strings and Text: VS Code and Cursor refuse a Box in one, and the desk did
    // not draw there. The desktop app draws a Box in one as a chromeless card, so its pills keep theirs.
    const isBoxButton = e.surface === 'desktop'
    // VS Code and Cursor draw every Button as a native blue one unless it is `secondary`: only the main
    // action of a row, or an open toggle, stays blue there.
    const isNativeButton = isBoxButton === false && isTerminal === false
    const isEditor = e.surface === 'vscode'
    // Some terminals, the desktop app's Terminal panel among them, draw 📌 and ⏸ one column wide where
    // Claude Code counts two: the rest of the line shifted and left a stray letter. The terminal goes without.
    const pin = isTerminal ? '' : '📌 '
    // VS Code spaces in whole lines and draws `xs` and `sm` as none down, which packed the desk tight
    // there: a step that small takes a line in the editor.
    const down = (step: Space): Space => (isEditor && (step === 'xs' || step === 'sm') ? 1 : step)
    const tint = (tone: Tone) => (isTerminal ? undefined : TINT[tone])

    // A Button holding a Box is a card: the desktop draws it with no chrome, so the Box is the whole look
    // (a text link, or a filled button); VS Code draws the label alone as its native button.
    type Action = {
      key: string
      label: string
      onPress: (press: { surface: Parameters<typeof $.ui.copy>[0]['surface'] }) => unknown
      // filled: the one main action of its row. quiet: dim, with a square fill only while hovered (Pin, Hide, Cancel).
      kind?: 'filled' | 'quiet'
      // A toggle whose box is open draws its label in its colour.
      isOn?: boolean
      color?: string
      // An icon button draws this SVG in place of its label (the terminal shows the label).
      svg?: string
      // A small icon with little padding, to sit inside a line of footnote text.
      isCompact?: boolean
    }
    // A Box has no corner radius, so a border, clear on a pill and the fill's own colour on a filled
    // button, rounds it: 'single' gives 8px corners, 'round' 12px. Hover nudges the pill's tint a step
    // darker. A quiet action (Pin, Hide, Cancel) has no tint until hovered.
    // What each action does is told in the help panel, not in tooltips: a hover reveal shows at once,
    // with no delay, and flickered as the pointer crossed a row.
    const pill = (a: Action) => {
      const scope = 'btn:' + a.key
      const isFilled = a.kind === 'filled'
      if (isTerminal) {
        // Not `plain`: the terminal then draws each in brackets, where plain labels ran together as words.
        return (
          <Button key={focusKey(a.key)} label={a.label} variant={isFilled ? 'primary' : undefined} onPress={a.onPress}>
            <Text color={a.isOn === true ? a.color : undefined} dimColor={a.kind === 'quiet'}>
              {a.label}
            </Text>
          </Button>
        )
      }
      if (isNativeButton) {
        return (
          <Button
            key={focusKey(a.key)}
            label={a.label}
            variant={isFilled || a.isOn === true ? 'primary' : 'secondary'}
            // VS Code draws a secondary button pale blue, and a dim one grey.
            dimColor={isFilled === false && a.isOn !== true}
            onPress={a.onPress}
          />
        )
      }
      const fill = isFilled ? (a.color ?? 'text') : isTerminal ? undefined : a.isOn === true ? TINT.buttonHover : a.kind === 'quiet' ? undefined : TINT.button

      return (
        <Button key={focusKey(a.key)} plain label={a.label} variant={isFilled ? 'primary' : undefined} onPress={a.onPress}>
          <Box
            // The desktop app draws its own hover behind a plain button, with corners a plugin can't change:
            // 6px on a button like a quiet one, or 12px on one holding a bordered or filled Box. So a quiet
            // one has no border or fill of its own, only that 6px hover, and a little height so a short
            // label or the copy icon reads as a rectangle, not a pill.
            borderStyle={isTerminal || a.kind === 'quiet' ? undefined : 'single'}
            borderColor={isFilled ? fill : '#00000000'}
            paddingX={a.isCompact === true ? 'xs' : 1}
            // A border brings a tall default padding; a labelled button is cut to a quiet one's height, so a
            // row of them lines up. An icon button keeps it, to stay as wide as it is tall.
            paddingY={a.kind === 'quiet' || a.svg === undefined ? 'xs' : undefined}
            backgroundColor={fill}
            // A hover style may not hold undefined, so a filled or quiet button and the terminal only join the group.
            hover={isFilled || isTerminal || a.kind === 'quiet' ? { scope } : { scope, backgroundColor: TINT.buttonHover }}
          >
            {a.svg !== undefined && Svg !== undefined ? (
              // 22 by 18 px with one cell of padding a side: as wide as the pill is tall, so it is square.
              // A compact one keeps the drawing's shape at footnote height.
              <Svg source={a.svg} alt={a.label} width={a.isCompact === true ? 17 : 22} height={a.isCompact === true ? 14 : 18} />
            ) : (
              <Text
                size="footnote"
                // An open toggle keeps its weight: semibold widened it, and the buttons after it jumped aside.
                weight={isFilled ? 'semibold' : 'medium'}
                color={isFilled ? 'inverseText' : a.isOn === true ? a.color : undefined}
                dimColor={a.kind === 'quiet'}
                hover={{ scope, dimColor: false }}
              >
                {a.label}
              </Text>
            )}
          </Box>
        </Button>
      )
    }
    const actionRow = (key: string, list: Action[], trailing: Action[] = []) => (
      <Box key={key} flexDirection="row" flexWrap="wrap" alignItems="center" columnGap="sm" rowGap={down('sm')}>
        {list.map(pill)}
        {trailing.length > 0 && <Box flexGrow={1} />}
        {trailing.map(pill)}
      </Box>
    )

    // One popover or text box open at a time across the desk, so on the desktop the one text field there
    // is the one just opened (see autoFocusKey).
    const togglePopover = (key: string) =>
      update($, view, cur => {
        const isOpening = cur.open[key] !== true
        if (isOpening) autoFocusKey = key
        const open = Object.fromEntries(Object.entries(cur.open).filter(([one]) => POPOVER_KEY.test(one) === false))

        return { ...cur, open: { ...open, [key]: isOpening } }
      })
    const toggleField = async (key: string) => {
      await togglePopover(key)
      if (isPopover && (await read($, view)).open[key] === true) await $.ui.focus({ requestId: DESK, key: focusKey(key) }).catch(() => undefined)
    }
    const toggleComposer = (sid: string, kind: 'note' | 'msg') => toggleField(kind + ':' + sid)
    const cancelComposer = async (key: string) => {
      await setDraft(key, '')
      await closePopover(key)
    }
    const isPopover = isBoxButton && isDesk
    // On the desktop the one text field open, over the top of the view (typingSlot).
    const typingKey = isPopover ? Object.keys(v.open).find(key => v.open[key] === true && /^(search|note:|msg:|reason:|other:)/.test(key)) : undefined
    const autoFocusOf = (key: string) => (autoFocusKey === key ? { autoFocus: true as const } : {})

    // On the desktop it floats at the top of the view: the window's first row, read again on every scroll.
    const typingBox = (key: string, heading: string, hint: string, color: string | undefined, parts: RenderChildren[]) => {
      const body = [
        <Box key={'head-' + key} flexDirection="column">
          <Text weight="semibold" color={color} wrap="truncate-end">
            {heading}
          </Text>
          <Text size="footnote" dimColor>
            {hint}
          </Text>
        </Box>,
        ...parts,
      ]

      return isPopover ? (
        // Square: as wide as the desk, round corners showed the cards through them.
        popup('box-' + key, { left: 0, right: 0, top: (e.props.scroll?.offset ?? 0) + 0.4 }, body, 'single')
      ) : (
        <Box key={'box-' + key} flexDirection="column" gap={down('sm')} borderStyle="round" borderDimColor paddingX="md" paddingY={down('sm')}>
          {body}
        </Box>
      )
    }
    // A note or message box: in its card, or on the desktop over the top of the view (typingSlot).
    const composer = (c: Card, kind: 'note' | 'msg') => {
      const isNote = kind === 'note'
      const key = kind + ':' + c.sid
      const submit: Action = {
        key: 'submit-' + key,
        label: isNote ? 'Save note' : 'Send',
        kind: 'filled',
        onPress: () => (isNote ? addNote(c) : sendMessage(c)),
      }
      const cancel: Action = { key: 'cancel-' + key, label: 'Cancel', kind: 'quiet', onPress: () => cancelComposer(key) }

      return typingBox(
        key,
        isNote ? `${pin}New note for yourself${isPopover ? ` · ${c.title}` : ''}` : `↗ Message to “${c.title}”`,
        isNote
          ? 'Stays pinned to this card until you mark it done. The agent never sees it.'
          : 'Arrives in that session’s chat as a message from you. The agent reads it at its next step, even mid-task.',
        isNote ? 'warning' : 'planMode',
        [
          <Input
            key={fieldKey(key)}
            {...autoFocusOf(key)}
            rows={3}
            placeholder={isNote ? 'e.g. waiting on review before merging' : 'e.g. stop after this file and wait for me'}
            value={v.drafts[key] ?? ''}
            onInput={value => void setDraft(key, value)}
            onSubmit={() => void (isNote ? addNote(c) : sendMessage(c))}
            // The desktop app draws a submit label as a button beside the field, which repeated Save note
            // and Send; the terminal shows it as a key hint.
            submitLabel={isBoxButton ? undefined : isNote ? 'save' : 'send'}
          />,
          // VS Code draws the field's own submit button beside it, so a second one would repeat it.
          actionRow('row-' + key, [], isNativeButton ? [cancel] : [cancel, submit]),
        ],
      )
    }
    // Answering a question from the desk (Ask.isAnswerable). One question with one pick answers in a tap;
    // otherwise picks wait in the view's drafts, one label a line under `pick:<id>:<question index>`,
    // until Send. A typed answer (Other) is written under `other:<id>:<index>` and joins the picks.
    const pickKey = (ask: Ask, i: number) => `pick:${ask.id}:${i}`
    const otherKey = (ask: Ask, i: number) => `other:${ask.id}:${i}`
    const picksIn = (drafts: Record<string, string>, ask: Ask, i: number) =>
      (drafts[pickKey(ask, i)] ?? '').split('\n').filter(one => one !== '')
    const isOneTap = (ask: Ask) => ask.questions.length === 1 && ask.questions[0]?.multiSelect !== true
    const answerAsk = async (c: Card, ask: Ask, answers: Record<string, string>) => {
      // The pressed button goes with the question, and a focused element that goes sent the pane to the
      // top: focus moves to the card's own Add a note first.
      if (isPopover) await $.ui.focus({ requestId: DESK, key: focusKey('note-btn:' + c.sid) }).catch(() => undefined)
      const isSent = await change<OpenQuestion>($, QUESTION_KEY + ask.id, q =>
        q === undefined || q.answers !== undefined ? undefined : { ...q, answers },
      )
      if (isSent) {
        await update($, view, cur => ({
          ...cur,
          drafts: Object.fromEntries(Object.entries(cur.drafts).filter(([key]) => key.split(':')[1] !== ask.id)),
        }))
      }
      $.ui.toast(isSent ? `Answered “${c.title}”` : `“${c.title}” already has its answer`)
      await refresh($)
    }
    const pickAnswer = async (c: Card, ask: Ask, i: number, label: string) => {
      const q = ask.questions[i]
      if (q === undefined) return
      if (isOneTap(ask)) return answerAsk(c, ask, { [q.question]: label })
      await update($, view, cur => {
        const had = picksIn(cur.drafts, ask, i)
        const picks = q.multiSelect !== true ? [label] : had.includes(label) ? had.filter(one => one !== label) : [...had, label]

        return { ...cur, drafts: { ...cur.drafts, [pickKey(ask, i)]: picks.join('\n') } }
      })
    }
    const sendAnswers = async (c: Card, ask: Ask) => {
      const { drafts } = await read($, view)
      const answers: Record<string, string> = {}
      for (const [i, q] of ask.questions.entries()) {
        const picks = picksIn(drafts, ask, i)
        if (picks.length === 0) {
          $.ui.toast(`Pick an answer to “${oneLine(q.question, 60)}” first`)

          return
        }
        answers[q.question] = picks.join(', ')
      }
      await answerAsk(c, ask, answers)
    }
    const useOther = async (c: Card, ask: Ask, i: number) => {
      const key = otherKey(ask, i)
      const text = oneLine(await draftOf(key), 500)
      if (text === '') return
      await closePopover(key)
      await setDraft(key, '')
      await pickAnswer(c, ask, i, text)
    }
    const otherField = (c: Card, ask: Ask, i: number) => (
      <Input
        key={fieldKey(otherKey(ask, i))}
        {...autoFocusOf(otherKey(ask, i))}
        placeholder="Your own answer"
        value={v.drafts[otherKey(ask, i)] ?? ''}
        onInput={value => void setDraft(otherKey(ask, i), value)}
        onSubmit={() => void useOther(c, ask, i)}
        submitLabel={isBoxButton ? undefined : 'answer'}
      />
    )
    const otherActions = (c: Card, ask: Ask, i: number) =>
      actionRow('other-act:' + ask.id + ':' + i, [], [
        { key: 'cancel-' + otherKey(ask, i), label: 'Cancel', kind: 'quiet', onPress: () => closePopover(otherKey(ask, i)) },
        { key: 'use-' + otherKey(ask, i), label: isOneTap(ask) ? 'Answer' : 'Use this', kind: 'filled', onPress: () => useOther(c, ask, i) },
      ])
    const question = (c: Card, ask: Ask, q: Ask['questions'][number], i: number) => {
      const picks = picksIn(v.drafts, ask, i)
      const typed = picks.filter(one => q.options.includes(one) === false)

      return (
        <Box key={'q-' + c.sid + '-' + i} flexDirection="column" gap={down('xs')}>
          <Text weight="semibold" maxLines={3}>
            {q.question}
          </Text>
          {ask.isAnswerable !== true
            ? q.options.map((label, j) => (
                <Text key={'o-' + c.sid + '-' + i + '-' + j} size="footnote" wrap="truncate-end">
                  ○ {label}
                </Text>
              ))
            : actionRow('opts:' + ask.id + ':' + i, [
                ...q.options.map((label, j): Action => ({
                  key: `answer:${ask.id}:${i}:${j}`,
                  label,
                  isOn: picks.includes(label),
                  color: 'permission',
                  onPress: () => pickAnswer(c, ask, i, label),
                })),
                {
                  key: `other-btn:${ask.id}:${i}`,
                  label: 'Other…',
                  kind: 'quiet',
                  isOn: v.open[otherKey(ask, i)] === true,
                  onPress: () => toggleField(otherKey(ask, i)),
                },
              ])}
          {typed.map(one => (
            <Text key={'typed-' + ask.id + '-' + i + '-' + one} size="footnote" color="permission">
              ✎ {one}
            </Text>
          ))}
          {isPopover === false && v.open[otherKey(ask, i)] === true && (
            <Box key={'other-' + ask.id + '-' + i} flexDirection="column" gap={down('sm')}>
              {otherField(c, ask, i)}
              {otherActions(c, ask, i)}
            </Box>
          )}
        </Box>
      )
    }
    const reasonField = (d: Decision) => (
      <Input
        key={fieldKey('reason:' + d.id)}
        {...autoFocusOf('reason:' + d.id)}
        placeholder="Reason (optional; the agent reads it if you deny)"
        value={v.drafts['reason:' + d.id] ?? ''}
        onInput={value => void setDraft('reason:' + d.id, value)}
        onSubmit={() => void decide(d, 'deny')}
        // The desktop app draws a field's submit label as a button, which would repeat ✕ Deny.
        submitLabel={isBoxButton ? undefined : 'deny'}
      />
    )
    const decisionCard = (d: Decision) => (
      <Box
        key={'d-' + d.id}
        flexDirection="column"
        gap={down('sm')}
        borderStyle="round"
        borderColor="permission"
        backgroundColor={typingKey === 'reason:' + d.id ? TYPING_TINT.permission : tint('permission')}
        paddingX="md"
        paddingY={down('sm')}
      >
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
          <Text weight="semibold" wrap="truncate-end">
            {titleOf(d.sid)}
          </Text>
          <Text size="footnote" weight="semibold" color="permission">
            ● needs your OK
          </Text>
        </Box>
        <Text maxLines={4}>
          <Text weight="semibold">{d.tool}: </Text>
          <Text mono>{d.summary === '' ? '(no detail)' : d.summary}</Text>
        </Text>
        {isPopover === false && reasonField(d)}
        {actionRow('d-act-' + d.id, [
          {
            key: 'approve:' + d.id,
            label: '✓ Approve',
            kind: 'filled',
            color: 'success',
            onPress: () => decide(d, 'approve'),
          },
          {
            key: 'deny:' + d.id,
            label: '✕ Deny',
            onPress: () => decide(d, 'deny'),
          },
          ...(isPopover
            ? [
                {
                  key: 'reason-btn:' + d.id,
                  label: 'Deny with a reason',
                  kind: 'quiet' as const,
                  isOn: v.open['reason:' + d.id] === true,
                  color: 'permission',
                  onPress: () => toggleField('reason:' + d.id),
                },
              ]
            : []),
        ])}
      </Box>
    )

    if (isHold) {
      const id = e.requestId.slice(HOLD_PANE.length)
      const d = snap.pending.find(one => one.id === id)

      return (
        <Box flexDirection="column" gap="md">
          <Text dimColor>This session is on hold. Decide here or from any agent desk.</Text>
          {d === undefined ? <Text dimColor>Loading…</Text> : decisionCard(d)}
        </Box>
      )
    }

    const waitingOf = (sid: string) => snap.pending.filter(d => d.sid === sid).length
    // Waiting on your answer: an open question or plan, or the desktop app's "needs action" once the turn is over.
    const needsInput = (c: Card) => c.ask !== undefined || (c.needsAction !== '' && c.isWorking === false)
    const isPinned = (c: Card) => snap.pinned[c.sid] !== undefined

    const card = (c: Card) => {
      const isSelf = c.sid === snap.self
      const isHeld = snap.held.includes(c.sid)
      const isHidden = (snap.hidden[c.sid] ?? 0) >= c.lastAt
      const waiting = waitingOf(c.sid)
      const notes = snap.notes.filter(n => n.sid === c.sid && n.isSent === false)
      const lastSent = snap.notes.filter(n => n.sid === c.sid && n.isSent).at(-1)
      const canMessage = isSelf === false && (c.isLive || now - c.lastAt < 30 * MINUTE_MS)
      const logKey = 'log:' + c.sid
      const noteKey = 'note:' + c.sid
      const msgKey = 'msg:' + c.sid
      const isLogOpen = v.open[logKey] === true
      const isNoteOpen = v.open[noteKey] === true
      const isMsgOpen = canMessage && v.open[msgKey] === true
      const state: { text: string; color?: string } =
        waiting > 0
          ? { text: '● waiting on you', color: 'permission' }
          : c.ask !== undefined
            ? { text: c.ask.kind === 'plan' ? '● plan to approve' : '● asked you', color: 'permission' }
          : c.isWorking
            ? { text: '● working', color: 'claude' }
            : c.isLive
              ? { text: `● open · idle ${ago(now - c.lastAt).replace(' ago', '')}`, color: 'success' }
              : { text: `○ last active ${ago(now - c.lastAt)}` }
      const where = [c.project, c.app].filter(one => one !== '').join(' · ')
      // A session with no transcript on this machine is titled by its desk label, which already ends in its short ID.
      const isIdInTitle = c.title.includes(c.sid.slice(0, 6))

      const list: Action[] = []
      if (c.events.length > 0) {
        list.push({
          key: 'log-btn:' + c.sid,
          label: `Activity (${c.events.length})`,
          isOn: isLogOpen,
          onPress: () => toggle(logKey),
        })
      }
      list.push({
        key: 'note-btn:' + c.sid,
        label: `${pin}Add a note`,
        isOn: isNoteOpen,
        color: 'warning',
        onPress: () => toggleComposer(c.sid, 'note'),
      })
      if (canMessage) {
        list.push({
          key: 'msg-btn:' + c.sid,
          label: '↗ Message the agent',
          isOn: isMsgOpen,
          color: 'planMode',
          onPress: () => toggleComposer(c.sid, 'msg'),
        })
      }
      if (isSelf === false && c.desktopId !== undefined) {
        list.push({
          key: 'open:' + c.sid,
          label: 'Open in app',
          onPress: () => openInApp(c),
        })
      }
      if (isSelf === false && c.desktopId === undefined && c.cwd !== '') {
        // On macOS a closed terminal session reopens in one press; an open one, or any elsewhere, only offers its command.
        list.push(
          c.isLive === false && c.isWorking === false && platform === 'macos'
            ? { key: 'resume:' + c.sid, label: 'Resume in Terminal', onPress: press => resumeInTerminal(c, press.surface) }
            : { key: 'copy:' + c.sid, label: 'Copy resume command', onPress: press => copyResume(c, press.surface) },
        )
      }
      if (isSelf === false && c.hasDesk && c.isLive) {
        list.push({
          key: 'hold:' + c.sid,
          label: isHeld ? 'Release hold' : 'Hold',
          isOn: isHeld,
          color: 'permission',
          onPress: () => toggleHold(c.sid),
        })
      }
      const pinAction: Action = {
        key: 'pin:' + c.sid,
        label: isPinned(c) ? 'Unpin' : 'Pin',
        kind: 'quiet',
        onPress: () => togglePin(c.sid),
      }
      const trailing: Action[] =
        isSelf === false
          ? [
              pinAction,
              {
                key: 'hide:' + c.sid,
                label: isHidden ? 'Unhide' : 'Hide',
                kind: 'quiet',
                onPress: () => setHidden(c.sid, isHidden === false),
              },
            ]
          : [pinAction]

      const ask = c.ask
      const typingFor =
        typingKey === noteKey ? 'note'
        : typingKey === msgKey ? 'msg'
        : typingKey?.startsWith(`other:${c.ask?.id}:`) === true ? 'permission'
        : undefined

      return (
        <Box
          key={'c-' + c.sid}
          flexDirection="column"
          gap={down('sm')}
          borderStyle={isTerminal || waiting > 0 ? 'round' : undefined}
          borderColor={waiting > 0 ? 'permission' : undefined}
          borderDimColor={waiting === 0}
          backgroundColor={typingFor === undefined ? tint('card') : TYPING_TINT[typingFor]}
          paddingX="md"
          paddingY={down('sm')}
          hover={isTerminal || typingFor !== undefined ? undefined : { backgroundColor: TINT.cardHover }}
        >
          <Box flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
              <Box flexDirection="row" alignItems="center" columnGap="xs" flexShrink={1}>
                <Box flexShrink={1}>
                  <Text weight="semibold" wrap="truncate-end">
                    {c.title}
                  </Text>
                </Box>
                {pill({
                  key: 'copy-id:' + c.sid,
                  label: 'Copy ID',
                  kind: 'quiet',
                  svg: COPY_ICON,
                  isCompact: true,
                  onPress: press => copyText(c.sid, press.surface, 'Session ID copied.'),
                })}
              </Box>
              <Text
                size="footnote"
                weight="semibold"
                color={state.color}
                dimColor={state.color === undefined}
              >
                {state.text}
              </Text>
            </Box>
            <Text size="footnote" dimColor wrap="truncate-end">
              {where}
              {where === '' || isIdInTitle ? '' : ' · '}
              {isIdInTitle ? '' : <Text mono>{c.sid.slice(0, 8)}</Text>}
              {isSelf ? <Text color="claude"> · this session</Text> : ''}
            </Text>
          </Box>
          {isHeld && (
            <Text size="footnote" weight="semibold" color="permission">
              {isTerminal ? '' : '⏸ '}On hold: its shell commands and file edits wait for your OK here.
            </Text>
          )}
          {c.isWorking && c.lastAsk !== '' ? (
            <Text maxLines={3}>
              <Text weight="semibold" color="claude">
                Working on{' '}
              </Text>
              “{c.lastAsk}”
            </Text>
          ) : (
            <Box flexDirection="column" gap="xs">
              {c.brief !== '' && <Text maxLines={3}>{c.brief}</Text>}
              {c.lastAsk !== '' && (
                <Text size="footnote" dimColor wrap="truncate-end">
                  You last asked: “{c.lastAsk}”
                </Text>
              )}
            </Box>
          )}
          {ask !== undefined && (
            <Box key={'ask-' + c.sid} flexDirection="column" gap={down('sm')} backgroundColor={tint('permission')} paddingX="sm" paddingY="xs">
              {ask.kind === 'plan' ? (
                <Text weight="semibold" color="permission">
                  It has a plan waiting for your approval.
                </Text>
              ) : (
                ask.questions.map((q, i) => question(c, ask, q, i))
              )}
              {ask.isAnswerable === true && isOneTap(ask) === false && (
                actionRow('send:' + ask.id, [], [{ key: 'send-answers:' + ask.id, label: 'Send answers', kind: 'filled', onPress: () => sendAnswers(c, ask) }])
              )}
              <Text size="footnote" dimColor>
                {ask.isAnswerable !== true
                  ? 'Answer it in that session.'
                  : isOneTap(ask)
                    ? 'Pick one here or in that session.'
                    : 'Pick an answer to each, then Send; or answer in that session.'}
              </Text>
            </Box>
          )}
          {c.needsAction !== '' && (
            <Text color="permission">
              <Text weight="semibold">Needs you: </Text>
              {c.needsAction}
            </Text>
          )}
          {notes.map(n => {
            const done: Action = {
              key: 'done:' + n.id,
              label: '✓ Done',
              kind: 'quiet',
              onPress: () => doneNote(n.id),
            }

            return (
              <Box key={'n-' + n.id} flexDirection="column" backgroundColor={tint('warning')} paddingX="sm" paddingY="xs">
                <Box flexDirection="row" alignItems="center" gap="sm">
                  <Box flexGrow={1} flexShrink={1}>
                    <Text maxLines={3}>
                      {pin}{n.text}{' '}
                      <Text size="footnote" dimColor>
                        · {ago(now - n.at)}
                      </Text>
                    </Text>
                  </Box>
                  {pill(done)}
                </Box>
              </Box>
            )
          })}
          {lastSent !== undefined && (
            <Text size="footnote" wrap="truncate-end">
              <Text weight="semibold" color="planMode">
                ↗ You messaged it {ago(now - lastSent.at)}:
              </Text>{' '}
              “{lastSent.text}”
            </Text>
          )}
          {actionRow('act-' + c.sid, list, trailing)}
          {isNoteOpen && isPopover === false && composer(c, 'note')}
          {isMsgOpen && isPopover === false && composer(c, 'msg')}
          {isLogOpen && (
            <Box
              key={'log-' + c.sid}
              flexDirection="column"
              backgroundColor={tint('neutral')}
              paddingX="sm"
              paddingY="xs"
            >
              <Text size="footnote" weight="semibold" dimColor>
                RECENT ACTIVITY · newest first
              </Text>
              {c.events
                .slice(-EVENTS_SHOWN)
                .reverse()
                .map(ev => (
                  <Text key={'ev-' + ev.id} size="footnote" wrap="truncate-end">
                    <Text color={COLOUR[ev.status]}>{MARK[ev.status]}</Text> <Text dimColor>{ago(now - ev.at)}</Text>{' '}
                    <Text weight="semibold">{ev.tool}</Text>
                    {ev.agentId === undefined ? '' : ' (subagent)'} {ev.summary}
                    {ev.reason ? <Text color="error"> — {ev.reason}</Text> : ''}
                  </Text>
                ))}
            </Box>
          )}
        </Box>
      )
    }

    // Search and the time filter narrow the sessions only: a decision or question waiting on you always shows.
    const isHiddenCard = (c: Card) => (snap.hidden[c.sid] ?? 0) >= c.lastAt
    const range = RANGES.find(r => r.key === v.range) ?? WEEK
    const query = (v.drafts.search ?? '').trim().toLowerCase()
    const startOfToday = new Date(now).setHours(0, 0, 0, 0)
    const isInRange = (c: Card, key: Range) =>
      key === 'now'
        ? c.isLive || c.isWorking || waitingOf(c.sid) > 0 || needsInput(c)
        : key === 'today'
          ? c.lastAt >= startOfToday
          : key === '3d'
            ? now - c.lastAt < 3 * DAY_MS
            : true
    const searched = snap.cards.filter(
      c => query === '' || [c.title, c.project, c.app, c.lastAsk, c.brief].some(field => field.toLowerCase().includes(query)),
    )
    const inRange = searched.filter(c => isInRange(c, range.key))
    const shown = inRange.filter(c => isHiddenCard(c) === false)
    const hiddenCards = inRange.filter(isHiddenCard)
    // The numbers at the top count every session, whatever the filters.
    const listed = snap.cards.filter(c => isHiddenCard(c) === false)
    // Sessions waiting on your answer go on top, past the filters, as a decision does; each card shows once.
    const needy = listed.filter(needsInput)
    const rest = shown.filter(c => needsInput(c) === false)
    const pinnedCards = rest.filter(isPinned)
    const current = rest.filter(c => isPinned(c) === false && (c.isWorking || waitingOf(c.sid) > 0))
    const earlier = rest.filter(c => isPinned(c) === false && c.isWorking === false && waitingOf(c.sid) === 0)
    const workingCount = listed.filter(c => c.isWorking).length
    // A popup floats over what follows it (see `stack`) on a zero-height line under its row, so
    // opening it moves nothing. Opening one closes the other.
    const popup = (
      key: string,
      place: { left?: number; right?: number; width?: number; top?: number },
      children: RenderChildren,
      borderStyle: 'round' | 'single' = 'round',
    ) =>
      isNativeButton ? (
        // VS Code draws a floating box without its fill, over the cards, so there it pushes them down.
        <Box key={key} flexDirection="column" gap={down('xs')} borderStyle="round" borderDimColor paddingX={1} paddingY={down('xs')} marginTop={down('xs')}>
          {children}
        </Box>
      ) : (
      <Box key={key} height={0}>
        <Box
          position="absolute"
          top={0.4}
          {...place}
          // inverseText is the colour behind the text, so the popup is opaque in light and dark.
          backgroundColor="inverseText"
          borderStyle={borderStyle}
          borderDimColor
        >
          {/* The padding sits inside: on the outer box it widened it past the pane's right edge. */}
          <Box flexDirection="column" gap="xs" paddingX={1} paddingY="xs">
            {children}
          </Box>
        </Box>
      </Box>
      )
    const setRange = (key: Range) =>
      update($, view, cur => ({ ...cur, range: key, open: { ...cur.open, filters: false } }))
    const clearFilters = () =>
      update($, view, cur => ({ ...cur, range: WEEK.key, drafts: { ...cur.drafts, search: '' } }))
    const countIn = (key: Range) => searched.filter(c => isInRange(c, key) && isHiddenCard(c) === false).length
    const rangeRow = (r: RangeOption) => {
      const scope = 'btn:range-' + r.key
      const isChosen = r.key === range.key
      if (isBoxButton === false) {
        return (
          <Button
            key={focusKey('range-' + r.key)}
            {...(isTerminal ? { plain: true as const } : { variant: isChosen ? ('primary' as const) : ('secondary' as const), dimColor: isChosen === false })}
            label={r.label}
            onPress={() => setRange(r.key)}
          >
            {r.label} <Text dimColor>{isChosen ? '✓ ' : ''}{String(countIn(r.key))}</Text>
          </Button>
        )
      }

      return (
        <Button key={focusKey('range-' + r.key)} plain label={r.label} onPress={() => setRange(r.key)}>
          <Box
            flexDirection="row"
            gap="md"
            borderStyle={isTerminal ? undefined : 'round'}
            borderColor="#00000000"
            paddingX={1}
            backgroundColor={isChosen && isTerminal === false ? TINT.button : undefined}
            hover={isTerminal ? { scope } : { scope, backgroundColor: TINT.buttonHover }}
          >
            <Box flexGrow={1}>
              <Text weight={isChosen ? 'semibold' : 'medium'}>{r.label}</Text>
            </Box>
            <Text dimColor={isChosen === false} weight={isChosen ? 'semibold' : undefined}>
              {isChosen ? '✓ ' : ''}
              {String(countIn(r.key))}
            </Text>
          </Box>
        </Button>
      )
    }
    const filterToggle: Action = {
      key: 'filter-btn',
      label: 'Filter',
      isOn: v.open.filters === true,
      // A filled funnel: a filter other than the last week is on.
      svg: icon(`<path d='M5 4h12l-4.6 5.4v4.1l-2.8 1.4V9.4Z' fill='${range.key === WEEK.key ? 'none' : ICON_GREY}' stroke='${ICON_GREY}' stroke-width='1.5' stroke-linejoin='round'/>`),
      onPress: () => togglePopover('filters'),
    }
    const searchField = (
      <Input
        key={fieldKey('search')}
        {...autoFocusOf('search')}
        placeholder="Search by title, project or what you asked"
        value={v.drafts.search ?? ''}
        onInput={value => void setDraft('search', value)}
        onSubmit={value => void setDraft('search', value)}
      />
    )
    // On the desktop the search field opens over the top of the view; the desk narrows as you type.
    const searchToggle: Action = {
      key: 'search-btn',
      label: query === '' ? 'Search by title, project or what you asked' : `Search: “${(v.drafts.search ?? '').trim()}”`,
      isOn: query !== '' || v.open.search === true,
      color: 'claude',
      onPress: () => toggleField('search'),
    }
    const searchRow = (
      <Box key="search-row" flexDirection="column">
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Box flexGrow={1} flexShrink={1}>
            {isPopover ? pill(searchToggle) : searchField}
          </Box>
          {pill(filterToggle)}
        </Box>
        {v.open.filters === true &&
          popup('filters', { right: 0, width: 30 }, [
            <Text key="filters-title" size="footnote" weight="semibold" dimColor>
              SHOW SESSIONS
            </Text>,
            ...RANGES.map(rangeRow),
          ])}
      </Box>
    )

    const stat = (n: number, label: string, color?: string) => (
      <Text>
        <Text size="heading" weight="bold" color={n > 0 ? color : undefined} dimColor={n === 0}>
          {String(n)}
        </Text>{' '}
        <Text dimColor>{label}</Text>
      </Text>
    )
    const heading = (label: string, count: number, color?: string) => (
      <Text size="footnote" weight="semibold" color={color} dimColor={color === undefined}>
        {label} <Text dimColor>· {count}</Text>
      </Text>
    )
    const helpToggle: Action = {
      key: 'help-btn',
      label: 'Help',
      isOn: v.open.help === true,
      svg: icon(`<circle cx='11' cy='9' r='6.6' fill='none' stroke='${ICON_GREY}' stroke-width='1.4'/><path d='M8.9 7.4a2.1 2.1 0 1 1 3 1.9c-.6.3-.9.7-.9 1.3v.3' fill='none' stroke='${ICON_GREY}' stroke-width='1.4' stroke-linecap='round'/><circle cx='11' cy='12.6' r='.85' fill='${ICON_GREY}'/>`),
      onPress: () => togglePopover('help'),
    }
    // One line of the help panel: the thing in its own colour, then what it means.
    const helpLine = (label: string, text: string, color?: string) => (
      <Text key={'h-' + label}>
        <Text weight="semibold" color={color}>
          {label}
        </Text>{' '}
        — {text}
      </Text>
    )
    const helpPanel = popup(
      'help',
      { left: 0, right: 0 },
      <Box flexDirection="column" gap="lg">
        <Box flexDirection="column" gap={down('sm')}>
          <Text size="footnote" weight="semibold" dimColor>
            WHAT THE STATUS MEANS
          </Text>
          {helpLine('● waiting on you', 'a call it is holding needs your Approve or Deny.', 'permission')}
          {helpLine('● asked you', 'it asked a question or has a plan for you to approve. The card shows it; answer it in that session.', 'permission')}
          {helpLine('● working', 'the agent is mid-turn.', 'claude')}
          {helpLine('● open · idle', 'the session is open and quiet.', 'success')}
          {helpLine('○ last active', 'the session is closed.')}
        </Box>
        <Box flexDirection="column" gap={down('sm')}>
          <Text size="footnote" weight="semibold" dimColor>
            WHAT THE BUTTONS DO
          </Text>
          {helpLine('✓ Approve / ✕ Deny', 'let a held call run, or block it. The agent reads your reason if you deny.', 'success')}
          {helpLine('Activity', 'the tool calls the session made most recently.')}
          {helpLine(`${pin}Add a note`, 'a reminder pinned to the card. Only you see it.', 'warning')}
          {helpLine('↗ Message the agent', 'it reads your message at its next step. Offered while a session is open or was active in the last 30 minutes.', 'planMode')}
          {helpLine('Hold', 'its shell commands and file edits wait for your OK on this desk. Offered for open sessions that run the desk too.', 'permission')}
          {helpLine('Open in app', 'switches to the session in the Claude desktop app.')}
          {platform === 'macos' && helpLine('Resume in Terminal', 'reopens a closed terminal session where it left off, in a new Terminal window.')}
          {helpLine(
            'Copy resume command',
            platform === 'macos'
              ? 'for a terminal session still open: copies the command that reopens it.'
              : 'copies the command that reopens a terminal session where it left off.',
          )}
          {helpLine('Copy ID', 'the icon beside a session’s short ID copies its full ID.')}
          {helpLine('Pin', 'keeps a session at the top, under PINNED, until you unpin it.')}
          {helpLine('Hide', 'tucks a session away. It comes back by itself when it does something new.')}
        </Box>
        <Box flexDirection="row" alignItems="center" gap="md">
          <Box flexGrow={1} flexShrink={1}>
            <Text size="footnote" dimColor>
              Search and the filter narrow the sessions; a decision or question waiting on you always shows. Enter saves a
              note or sends a message; Shift+Enter starts a new line.
            </Text>
          </Box>
          {pill({ key: 'help-close', label: 'Close', kind: 'quiet', onPress: () => togglePopover('help') })}
        </Box>
      </Box>,
    )
    const hiddenToggle: Action = {
      key: 'hidden-btn',
      label: v.open.hidden === true ? 'Collapse hidden sessions' : `Show ${hiddenCards.length} hidden`,
      isOn: v.open.hidden === true,
      onPress: () => toggle('hidden'),
    }

    // A floating Box paints over what comes before it in the tree, not after. So a stack lists its
    // parts in reverse under column-reverse: they show top to bottom as written here, and a popup in a
    // part paints over every part below it.
    const stack = (key: string, gap: Space, parts: RenderChildren[]) => (
      <Box key={key} flexDirection="column-reverse" gap={down(gap)}>
        {parts.filter(part => part !== false && part !== undefined).reverse()}
      </Box>
    )

    // Drawn first in the intro, under column-reverse, so it paints over the whole desk.
    const typingCard = snap.cards.find(c => typingKey === 'note:' + c.sid || typingKey === 'msg:' + c.sid)
    const typingCall = snap.pending.find(d => typingKey === 'reason:' + d.id)
    const [, typingAskId, typingIndex] = typingKey?.startsWith('other:') === true ? typingKey.split(':') : []
    const typingAsker = snap.cards.find(c => typingAskId !== undefined && c.ask?.id === typingAskId)
    const typingAsk = typingAsker?.ask
    const typingQuestion = typingAsk?.questions[Number(typingIndex)]
    const typingSlot =
      typingKey === 'search'
        ? typingBox('search', 'Search sessions', 'Narrows the sessions as you type. A decision or question waiting on you always shows.', 'claude', [
            searchField,
            actionRow('search-act', [], [
              ...(query === '' ? [] : [{ key: 'search-clear', label: 'Clear', kind: 'quiet' as const, onPress: () => setDraft('search', '') }]),
              { key: 'search-close', label: 'Done', kind: 'filled', onPress: () => closePopover('search') },
            ]),
          ])
        : typingCall !== undefined
          ? typingBox('reason:' + typingCall.id, `✕ Deny ${typingCall.tool} in “${titleOf(typingCall.sid)}”`, 'The agent reads your reason.', 'permission', [
              reasonField(typingCall),
              actionRow('reason-act-' + typingCall.id, [], [
                { key: 'cancel-reason:' + typingCall.id, label: 'Cancel', kind: 'quiet', onPress: () => closePopover('reason:' + typingCall.id) },
                { key: 'deny-reason:' + typingCall.id, label: '✕ Deny', kind: 'filled', onPress: () => decide(typingCall, 'deny') },
              ]),
            ])
          : typingAsker !== undefined && typingAsk !== undefined && typingQuestion !== undefined
            ? typingBox(typingKey ?? '', `Your answer · ${typingAsker.title}`, typingQuestion.question, 'permission', [
                otherField(typingAsker, typingAsk, Number(typingIndex)),
                otherActions(typingAsker, typingAsk, Number(typingIndex)),
              ])
            : typingCard !== undefined && composer(typingCard, typingKey?.startsWith('note:') === true ? 'note' : 'msg')

    return stack('desk', 'lg', [
      stack('top', 'xs', [
        <Box key="intro" flexDirection="column-reverse">
          {v.open.help === true && helpPanel}
          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1} flexShrink={1}>
              <Text size="footnote" dimColor>
                Your Claude Code sessions on this {platform === 'macos' ? 'Mac' : 'computer'} from the last 7 days, newest first.
              </Text>
            </Box>
            {pill(helpToggle)}
          </Box>
          {typingSlot}
        </Box>,
        <Box key="stats" flexDirection="row" flexWrap="wrap" gap="md">
          {stat(workingCount, 'working', 'claude')}
          {stat(snap.pending.length + needy.length, 'waiting on you', 'permission')}
          {stat(listed.length, 'this week')}
        </Box>,
      ]),
      snap.pending.length > 0 && (
        <Box key="waiting" flexDirection="column" gap="md">
          {heading('WAITING ON YOU', snap.pending.length, 'permission')}
          {snap.pending.map(decisionCard)}
        </Box>
      ),
      needy.length > 0 && (
        <Box key="needs-input" flexDirection="column" gap="md">
          {heading('NEEDS YOUR INPUT', needy.length, 'permission')}
          {needy.map(card)}
        </Box>
      ),
      snap.cards.length > 0 && searchRow,
      snap.cards.length > 0 && shown.length === 0 && hiddenCards.length === 0 && (
        <Box key="no-match" flexDirection="column" alignItems="flex-start" gap="sm">
          <Text dimColor>
            {query === '' ? `No sessions ${range.phrase}.` : `Nothing ${range.phrase} matches “${query}”.`}
          </Text>
          {pill({ key: 'clear-filters', label: 'Clear filters', kind: 'quiet', onPress: clearFilters })}
        </Box>
      ),
      pinnedCards.length > 0 && (
        <Box key="pinned" flexDirection="column" gap="md">
          {heading('PINNED', pinnedCards.length)}
          {pinnedCards.map(card)}
        </Box>
      ),
      current.length > 0 && (
        <Box key="now" flexDirection="column" gap="md">
          {heading('NOW', current.length, 'claude')}
          {current.map(card)}
        </Box>
      ),
      earlier.length > 0 && (
        <Box key="earlier" flexDirection="column" gap="md">
          {heading(range.earlier, earlier.length)}
          {earlier.map(card)}
        </Box>
      ),
      snap.cards.length === 0 && (
        <Text key="looking" dimColor>
          Looking for sessions…
        </Text>
      ),
      hiddenCards.length > 0 && (
        <Box key="hidden-toggle" flexDirection="column" alignItems="flex-start">
          {pill(hiddenToggle)}
        </Box>
      ),
      v.open.hidden === true && (
        <Box key="hidden" flexDirection="column" gap="md">
          {hiddenCards.map(card)}
        </Box>
      ),
    ])
  })
}
