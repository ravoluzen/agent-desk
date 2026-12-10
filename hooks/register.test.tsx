import { expect, mock, test } from 'claude-code/testing'

const NOW = 1_800_000_000_000
const PANE = {
  plugin: 'agent-desk',
  component: 'Pane',
  requestId: 'agent-desk',
  props: {
    title: 'Agent desk',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

// The shared store as two other sessions left it: one open with a tool call,
// a decision it waits on, and a note.
const STORE: Record<string, unknown> = {
  'session:self-sid': { sid: 'self-sid', label: 'my-app · self-s', updatedAt: NOW, seenAt: NOW, events: [] },
  // A spare the desktop app started in the background: it loaded the desk and never ran anything.
  'session:spare-sid': { sid: 'spare-sid', label: 'my-app · spare-', updatedAt: NOW, seenAt: NOW, events: [] },
  'session:other-sid': {
    sid: 'other-sid',
    label: 'my-app · other-',
    updatedAt: NOW - 5 * 60_000,
    seenAt: NOW - 10_000,
    events: [{ id: 't1', tool: 'Bash', summary: 'make test', at: NOW - 5 * 60_000, status: 'done' }],
  },
  'decision:t2': { id: 't2', sid: 'other-sid', tool: 'Bash', summary: 'git push', at: NOW - 1000 },
  notes: [{ id: 'n1', sid: 'other-sid', at: NOW - 60_000, text: 'check the PR first', isSent: false }],
}

const drawnText = (node: unknown): string => {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  const children = (node as { children?: unknown }).children

  return Array.isArray(children) ? children.map(drawnText).join('') : ''
}

const boxInButton = (node: unknown, isInButton = false): boolean => {
  if (node === null || typeof node !== 'object') return false
  const element = node as { type?: unknown; children?: unknown }
  if (isInButton && element.type === 'Box') return true
  const children = Array.isArray(element.children) ? element.children : []

  return children.some(child => boxInButton(child, isInButton || element.type === 'Button'))
}

test('the desk draws sessions, a decision and a note; activity opens on demand', async ($, on) => {
  on('session.id', () => ({ value: 'self-sid' }))
  on('session.info', () => ({ value: { transcriptPath: '' } }))
  on('session.cwd', () => ({ value: '/work/my-app' }))
  on('clock.now', () => ({ value: NOW }))
  on('env.get', () => ({ value: '/nowhere' }))
  on('fs.exists', () => ({ value: false }))
  on('store.keys', () => ({ value: Object.keys(STORE) }))
  on('store.get', (_, e) => {
    const ask = e as { key: string; isVersioned?: true }
    const value = STORE[ask.key]

    return ask.isVersioned === true ? { value, version: value === undefined ? 0 : 1 } : { value }
  })
  on('store.set', () => ({ value: { isSet: true, version: 2 } }))
  on('store.delete', () => ({ value: { isDeleted: true, version: 0 } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'agent-desk' } }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  on('ui.scroll', () => ({}))

  await $.command.run({
    command: 'agent-desk',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

  // Desktop last: the focus check at the end leaves the activity button under a new key.
  for (const surface of ['terminal', 'vscode', 'mobile', 'desktop'] as const) {
    // Scrolled down a little: the desktop's text field floats at the top of the view, wherever that is.
    const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, scroll: { offset: 12, bodyRows: 40 } } })
    expect((await ui.find({ type: 'Text', text: /WAITING ON YOU/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /git push/ }))?.text).toBe('Bash: git push')
    expect((await ui.find({ type: 'Text', text: /check the PR first/ })) !== undefined).toBe(true)
    // A card titled by its desk label ('my-app · other-') does not repeat the ID in the line under it.
    expect(drawnText(await ui.drawn()).includes('other-si')).toBe(false)
    // A session that never ran anything gets no card; this one keeps its own.
    expect(drawnText(await ui.drawn()).includes('spare-')).toBe(false)
    expect(drawnText(await ui.drawn()).includes('this session')).toBe(true)
    // Help is a popup: the ? icon opens it, its Close button closes it, and opening the filter closes it.
    expect(await ui.find({ type: 'Text', text: /Only you see it/ })).toBe(undefined)
    await ui.press({ key: 'help-btn' })
    expect((await ui.find({ type: 'Text', text: /Only you see it/ })) !== undefined).toBe(true)
    await ui.press({ key: 'help-close' })
    expect(await ui.find({ type: 'Text', text: /Only you see it/ })).toBe(undefined)
    await ui.press({ key: 'help-btn' })
    await ui.press({ key: 'filter-btn' })
    expect(await ui.find({ type: 'Text', text: /Only you see it/ })).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: /SHOW SESSIONS/ })) !== undefined).toBe(true)
    // Each popup's icon closes it too.
    await ui.press({ key: 'filter-btn' })
    expect(await ui.find({ type: 'Text', text: /SHOW SESSIONS/ })).toBe(undefined)
    await ui.press({ key: 'help-btn' })
    await ui.press({ key: 'help-btn' })
    expect(await ui.find({ type: 'Text', text: /Only you see it/ })).toBe(undefined)
    // Search narrows the sessions, not the decisions; Clear filters brings them back. On the desktop the
    // desk holds no text field at rest: the search field opens at the top, ready to type in.
    if (surface === 'desktop') {
      expect((await ui.findAll({ type: 'Input' })).length).toBe(0)
      await ui.press({ key: 'search-btn' })
      expect((await ui.find({ type: 'Input', key: 'search' }))?.props.autoFocus).toBe(true)
    }
    await ui.input({ key: 'search', text: 'zzz', kind: 'change' })
    expect((await ui.find({ type: 'Text', text: /Nothing active in the last week matches/ })) !== undefined).toBe(true)
    expect(await ui.find({ type: 'Text', text: /check the PR first/ })).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: /git push/ })) !== undefined).toBe(true)
    await ui.press({ key: 'clear-filters' })
    expect((await ui.find({ type: 'Text', text: /check the PR first/ })) !== undefined).toBe(true)
    // The open session stays under Active now; choosing a filter closes the popup.
    await ui.press({ key: 'filter-btn' })
    await ui.press({ key: 'range-now' })
    expect(await ui.find({ type: 'Text', text: /SHOW SESSIONS/ })).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: /check the PR first/ })) !== undefined).toBe(true)
    await ui.press({ key: 'filter-btn' })
    await ui.press({ key: 'range-week' })
    // The log is collapsed until asked for.
    expect(await ui.find({ type: 'Text', text: /make test/ })).toBe(undefined)
    await ui.press({ key: 'log-btn:other-sid' })
    expect((await ui.find({ type: 'Text', text: /make test/ })) !== undefined).toBe(true)
    await ui.press({ key: 'log-btn:other-sid' })
    // Opening the message box closes the note box; Cancel closes it again.
    await ui.press({ key: 'note-btn:other-sid' })
    expect((await ui.find({ type: 'Text', text: /New note for yourself/ })) !== undefined).toBe(true)
    await ui.press({ key: 'msg-btn:other-sid' })
    expect(await ui.find({ type: 'Text', text: /New note for yourself/ })).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: /Message to/ })) !== undefined).toBe(true)
    // The desktop app draws a field's submit label as a button: there Send and ✕ Deny are the only ones.
    const fields = (await ui.findAll({ type: 'Input' })).filter(f => /^(msg:other-sid|reason:t2)/.test(String(f.key)))
    expect(fields.length).toBe(surface === 'desktop' ? 1 : 2)
    for (const field of fields) expect(field.props.submitLabel === undefined).toBe(surface === 'desktop')
    // On the desktop the message box floats over the cards at the top of the view.
    const boxes = await ui.findAll({ type: 'Box' })
    expect(boxes.some(b => b.props.position === 'absolute' && b.props.top === 12.4)).toBe(surface === 'desktop')
    // There its card is tinted, so you can tell which session you are writing to.
    expect((await ui.find({ type: 'Box', key: 'c-other-sid' }))?.props.backgroundColor === '#48968c38').toBe(surface === 'desktop')
    await ui.press({ key: 'cancel-msg:other-sid' })
    expect(await ui.find({ type: 'Text', text: /Message to/ })).toBe(undefined)
    if (surface === 'desktop') {
      // A held call's reason opens at the top too, and opening another field closes it: one at most.
      expect((await ui.findAll({ type: 'Input' })).length).toBe(0)
      await ui.press({ key: 'reason-btn:t2' })
      expect((await ui.find({ type: 'Input', key: 'reason:t2' }))?.props.autoFocus).toBe(true)
      await ui.press({ key: 'note-btn:other-sid' })
      expect((await ui.findAll({ type: 'Input' })).map(f => f.key)).toEqual(['note:other-sid'])
      await ui.press({ key: 'cancel-note:other-sid' })
      expect((await ui.findAll({ type: 'Input' })).length).toBe(0)
    }
    // In VS Code and Cursor only the main action is a blue (primary) native button.
    if (surface === 'vscode') {
      expect((await ui.find({ type: 'Button', key: 'hide:other-sid' }))?.props.variant).toBe('secondary')
      expect((await ui.find({ type: 'Button', key: 'approve:t2' }))?.props.variant).toBe('primary')
      expect((await ui.find({ type: 'Button', key: 'hide:other-sid' }))?.props.dimColor).toBe(true)
      // VS Code draws a floating popup see-through over the cards, so there both sit in the flow.
      await ui.press({ key: 'help-btn' })
      await ui.press({ key: 'filter-btn' })
      expect((await ui.findAll({ type: 'Box' })).some(b => b.props.position === 'absolute')).toBe(false)
      await ui.press({ key: 'filter-btn' })
    }
    // VS Code and Cursor refuse a Box in a Button (the test surface does not), so only the desktop draws one.
    await ui.press({ key: 'filter-btn' })
    expect(boxInButton(await ui.drawn())).toBe(surface === 'desktop')
    // Some terminals draw 📌 a column narrower than Claude Code counts it, which breaks the line.
    expect(drawnText(await ui.drawn()).includes('📌')).toBe(surface !== 'terminal')
    await ui.press({ key: 'filter-btn' })
    if (surface !== 'desktop') {
      await ui.unmount()
      continue
    }
    // Scrolling drops focus from the button that holds it: it is drawn under a new key, so the desktop
    // app has nothing to keep in view and pull the pane back to.
    const person = { kind: 'person' } as const
    await $.ui.focus({ component: 'Pane', requestId: 'agent-desk', plugin: 'agent-desk', element: 'log-btn:other-sid', origin: person })
    await $.ui.scroll({ component: 'Pane', requestId: 'agent-desk', offset: 1, by: 1, bodyRows: 40, contentRows: 60, origin: person })
    await ui.redraw()
    const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
    expect(keys.includes('log-btn:other-sid')).toBe(false)
    expect(keys.includes('note-btn:other-sid')).toBe(true)
    await ui.press({ key: 'log-btn:other-sid~1' })
    expect((await ui.find({ type: 'Text', text: /make test/ })) !== undefined).toBe(true)
    // A note field opens with autoFocus and loses it once anything in the desk takes focus: the app hands
    // focus to an autoFocus element whenever focus is lost, and pulled the pane back to the open note.
    // A text field keeps focus through a scroll; the desk's own updates wait instead (the last test).
    const noteField = async () => (await ui.findAll({ type: 'Input' })).find(f => f.key === 'note:other-sid')
    await ui.press({ key: 'note-btn:other-sid' })
    expect((await noteField())?.props.autoFocus).toBe(true)
    await $.ui.focus({ component: 'Pane', requestId: 'agent-desk', plugin: 'agent-desk', element: 'note:other-sid', origin: person })
    await ui.redraw()
    expect((await noteField())?.props.autoFocus).toBe(undefined)
    await $.ui.scroll({ component: 'Pane', requestId: 'agent-desk', offset: 2, by: 1, bodyRows: 40, contentRows: 60, origin: person })
    await ui.redraw()
    expect((await noteField()) !== undefined).toBe(true)
    // Saving with the field focused closes it, focus going back to Add a note first.
    await ui.input({ key: 'note:other-sid', text: 'after review', kind: 'change' })
    await ui.press({ key: 'submit-note:other-sid' })
    expect((await noteField()) === undefined).toBe(true)
    await ui.unmount()
  }
})

test('on Windows a closed terminal session shows its folder name and offers a PowerShell resume command', async ($, on) => {
  // Home comes from USERPROFILE (no HOME); the transcript is found under it only if that fallback works.
  const ENV: Record<string, string> = { USERPROFILE: 'C:\\Users\\me' }
  const PROJECTS = 'C:\\Users\\me/.claude/projects'
  const ROW = { type: 'user', cwd: 'C:\\work\\my-app', entrypoint: 'cli', message: { content: 'fix the login bug' } }
  let copied = ''
  on('session.id', () => ({ value: 'self-sid' }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'windows' } }))
  on('session.cwd', () => ({ value: 'C:\\work\\my-app' }))
  on('clock.now', () => ({ value: NOW }))
  on('env.get', (_, e) => ({ value: ENV[(e as { name: string }).name] }))
  // The harness runs on macOS and puts the plugin's folder before a path it does not take as absolute.
  on('fs.exists', (_, e) => ({ value: (e as { path: string }).path.endsWith(PROJECTS) }))
  on('fs.list', (_, e) => {
    const entry = { size: 200, mtimeMs: NOW - 2 * 3_600_000, isLink: false }

    return (e as { path: string }).path.endsWith(PROJECTS)
      ? { value: [{ ...entry, name: 'C--work-my-app', kind: 'dir' }] }
      : { value: [{ ...entry, name: 'win-session-id.jsonl', kind: 'file' }] }
  })
  on('fs.read', () => ({ value: JSON.stringify(ROW) + '\n' }))
  on('store.keys', () => ({ value: [] }))
  on('store.get', (_, e) => ((e as { isVersioned?: true }).isVersioned === true ? { value: undefined, version: 0 } : { value: undefined }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('store.delete', () => ({ value: { isDeleted: true, version: 0 } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.copy', (_, e) => {
    copied = (e as { text: string }).text

    return { value: { isCopied: true } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'agent-desk' } }))
  on('session.surfaces', () => ({ value: [] }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: (e as { cwd: string }).cwd }))

  await $.session.start({ cwd: 'C:\\work\\my-app', surface: null, isInteractive: true })
  await $.command.run({
    command: 'agent-desk',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^my-app · Terminal/ })) !== undefined).toBe(true)
  expect(drawnText(await ui.drawn()).includes('C:\\work')).toBe(false)
  expect(await ui.find({ type: 'Button', key: 'resume:win-session-id' })).toBe(undefined)
  await ui.press({ key: 'copy:win-session-id' })
  expect(copied).toBe("Set-Location -LiteralPath 'C:\\work\\my-app'; claude --resume win-session-id")
  // The icon beside the short ID copies the whole ID.
  await ui.press({ key: 'copy-id:win-session-id' })
  expect(copied).toBe('win-session-id')
  await ui.unmount()
})

test('a session waiting on a question goes on top with its options; a pinned one gets its own section', async ($, on) => {
  const PROJECTS = '/Users/me/.claude/projects'
  const asker = [
    { type: 'user', cwd: '/work/my-app', entrypoint: 'cli', message: { content: 'set up the database' } },
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'Which database should it use?', header: 'Database', multiSelect: false, options: [{ label: 'Postgres', description: 'a server' }, { label: 'SQLite', description: 'a file' }] }] },
          },
        ],
      },
    },
  ]
  const quiet = [
    { type: 'user', cwd: '/work/my-app', entrypoint: 'cli', message: { content: 'tidy the readme' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
  ]
  // Asked, and the answer came back: nothing waits on you.
  const answered = [
    asker[0],
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: 'ExitPlanMode', input: { plan: 'p' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'approved' }] } },
  ]
  const transcripts: Record<string, unknown[]> = { 'asker-session.jsonl': asker, 'quiet-session.jsonl': quiet, 'answered-session.jsonl': answered }
  const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  // A store that keeps what is written, so a pin lands.
  const store = new Map<string, { value: unknown; version: number }>()
  on('session.id', () => ({ value: 'self-sid' }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'macos' } }))
  on('session.cwd', () => ({ value: '/work/my-app' }))
  const clock = mock.clock(on, { now: NOW })
  on('env.get', (_, e) => ({ value: (e as { name: string }).name === 'HOME' ? '/Users/me' : undefined }))
  on('fs.exists', (_, e) => ({ value: (e as { path: string }).path.endsWith(PROJECTS) }))
  on('fs.list', (_, e) => {
    const entry = { size: 200, mtimeMs: NOW - 2 * 3_600_000, isLink: false }

    return (e as { path: string }).path.endsWith(PROJECTS)
      ? { value: [{ ...entry, name: 'proj', kind: 'dir' }] }
      : { value: Object.keys(transcripts).map(name => ({ ...entry, name, kind: 'file' })) }
  })
  on('fs.read', (_, e) => ({ value: lines(transcripts[(e as { path: string }).path.split('/').at(-1) ?? ''] ?? []) }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.get', (_, e) => {
    const ask = e as { key: string; isVersioned?: true }
    const got = store.get(ask.key)

    return ask.isVersioned === true ? { value: got?.value, version: got?.version ?? 0 } : { value: got?.value }
  })
  on('store.set', (_, e) => {
    const ask = e as { key: string; value: unknown; ifVersion?: number }
    const version = store.get(ask.key)?.version ?? 0
    if (ask.ifVersion !== undefined && ask.ifVersion !== version) return { value: { isSet: false, version } }
    store.set(ask.key, { value: ask.value, version: version + 1 })

    return { value: { isSet: true, version: version + 1 } }
  })
  on('store.delete', (_, e) => {
    store.delete((e as { key: string }).key)

    return { value: { isDeleted: true, version: 0 } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'agent-desk' } }))
  on('session.surfaces', () => ({ value: [] }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  on('session.start', (_, e) => ({ cwd: (e as { cwd: string }).cwd }))

  await $.session.start({ cwd: '/work/my-app', surface: null, isInteractive: true })
  await $.command.run({
    command: 'agent-desk',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /NEEDS YOUR INPUT · 1/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /asked you/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /Which database should it use\?/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /○ SQLite/ })) !== undefined).toBe(true)
  // EARLIER holds the quiet and answered sessions, and this one (its desk record, with no transcript here).
  expect((await ui.find({ type: 'Text', text: /EARLIER THIS WEEK · 3/ })) !== undefined).toBe(true)
  expect(await ui.find({ type: 'Text', text: /PINNED/ })).toBe(undefined)
  // Pinning moves the quiet session out of EARLIER into PINNED; each card shows once.
  await ui.press({ key: 'pin:quiet-session' })
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /PINNED · 1/ })) !== undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /EARLIER THIS WEEK · 2/ })) !== undefined).toBe(true)
  expect((await ui.findAll({ type: 'Button', key: 'pin:quiet-session' })).length).toBe(1)
  expect((await ui.find({ type: 'Button', key: 'pin:quiet-session' }))?.props.label).toBe('Unpin')
  // While a text field has focus the desk's own updates wait, so no redraw pulls the pane back to the
  // field as you scroll; they resume once focus leaves it. Another desk pins a session meanwhile.
  const person = { kind: 'person' } as const
  await ui.press({ key: 'note-btn:answered-session' })
  await $.ui.focus({ component: 'Pane', requestId: 'agent-desk', plugin: 'agent-desk', element: 'note:answered-session', origin: person })
  const pinned = store.get('pinned')
  store.set('pinned', { value: { ...(pinned?.value as object), 'answered-session': NOW }, version: (pinned?.version ?? 0) + 1 })
  await clock.advance(5000)
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /PINNED · 1/ })) !== undefined).toBe(true)
  await $.ui.focus({ component: 'Pane', requestId: 'agent-desk', plugin: 'agent-desk', element: 'pin:quiet-session', origin: person })
  await clock.advance(5000)
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /PINNED · 2/ })) !== undefined).toBe(true)
  await ui.unmount()
})

test('a question asked in a session that loads the desk is answered from the desk', async ($, on) => {
  const store = new Map<string, { value: unknown; version: number }>()
  on('session.id', () => ({ value: 'self-sid' }))
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'macos' } }))
  on('session.cwd', () => ({ value: '/work/my-app' }))
  const clock = mock.clock(on, { now: NOW })
  on('env.get', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.get', (_, e) => {
    const ask = e as { key: string; isVersioned?: true }
    const got = store.get(ask.key)

    return ask.isVersioned === true ? { value: got?.value, version: got?.version ?? 0 } : { value: got?.value }
  })
  on('store.set', (_, e) => {
    const ask = e as { key: string; value: unknown; ifVersion?: number }
    const version = store.get(ask.key)?.version ?? 0
    if (ask.ifVersion !== undefined && ask.ifVersion !== version) return { value: { isSet: false, version } }
    store.set(ask.key, { value: ask.value, version: version + 1 })

    return { value: { isSet: true, version: version + 1 } }
  })
  on('store.delete', (_, e) => {
    store.delete((e as { key: string }).key)

    return { value: { isDeleted: true, version: 0 } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'agent-desk' } }))
  on('session.surfaces', () => ({ value: [] }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  on('session.start', (_, e) => ({ cwd: (e as { cwd: string }).cwd }))
  // The session's own dialog stays open: nobody answers it there.
  on('tool.call', { tool: 'AskUserQuestion' }, () => new Promise(() => undefined))

  await $.session.start({ cwd: '/work/my-app', surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const option = (label: string) => ({ label, description: '' })

  // One question, one pick: a tap answers it.
  const db = { question: 'Which database should it use?', header: 'Database', options: [option('SQLite'), option('Postgres')], multiSelect: false }
  const asked = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'toolu_q1', questions: [db] })
  await clock.advance(2000)
  await ui.redraw()
  expect((await ui.find({ type: 'Text', text: /Which database should it use\?/ })) !== undefined).toBe(true)
  await ui.press({ key: 'answer:toolu_q1:0:1' })
  await clock.advance(2000)
  expect((await asked).result).toEqual({ questions: [db], answers: { 'Which database should it use?': 'Postgres' } })
  await clock.advance(2000)
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /Which database should it use\?/ })).toBe(undefined)

  // Two questions wait for Send; Other opens over the top of the view and its text joins the picks.
  const style = { question: 'Which style?', header: 'Style', options: [option('Tabs'), option('Spaces')], multiSelect: false }
  const tools = { question: 'Which tools?', header: 'Tools', options: [option('Lint'), option('Format')], multiSelect: true }
  const second = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: 'toolu_q2', questions: [style, tools] })
  await clock.advance(2000)
  await ui.redraw()
  await ui.press({ key: 'answer:toolu_q2:0:1' })
  await ui.press({ key: 'answer:toolu_q2:1:0' })
  await ui.press({ key: 'other-btn:toolu_q2:1' })
  await ui.input({ key: 'other:toolu_q2:1', text: 'Typecheck', kind: 'change' })
  await ui.press({ key: 'use-other:toolu_q2:1' })
  expect((await ui.find({ type: 'Text', text: /✎ Typecheck/ })) !== undefined).toBe(true)
  await ui.press({ key: 'send-answers:toolu_q2' })
  await clock.advance(2000)
  expect((await second).result).toEqual({ questions: [style, tools], answers: { 'Which style?': 'Spaces', 'Which tools?': 'Lint, Typecheck' } })
  await ui.unmount()
})
