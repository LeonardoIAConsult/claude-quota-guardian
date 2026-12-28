import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { detectLang, langOf, TEXTS } from './i18n'
import { proofNoteName, projectHash } from './shared'

// The handoff cycle: Traspaso -> (checkpoint turn) -> Limpiar y seguir -> /clear.
// The hooks registered with `on` stand for the engine and the disk beneath the
// plugin; `pending` is what the continuity folder holds at each step.

const BAND = {
  plugin: 'quota-guardian-bar',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} },
} as const
const ROOT = 'C:/home/.claude/session-continuity'

// The engine hands paths over in the platform's own form (backslashes on Windows).
const slashes = (p: string): string => p.split(String.fromCharCode(92)).join('/')

type Pending = { consumed: boolean; checkpointFile: string | null; mtimeMs: number } | null

// this project's folder, the only one the bar looks in (cwd '/' in these tests)
const PROJECT = await projectHash('/')

type Disk = {
  pending: Pending
  ran: string[]
  pendingDir?: string
  // the session's cwd as $.session.cwd() reports it now (default '/')
  cwd?: string
  // paths the bar wrote with $.fs.write
  writes?: string[]
  // what $.session.id() reports now (default 's1')
  sessionId?: string
  shared?: { hash: string; json: object; transcriptMtime?: number }
  // the system's language as LC_ALL spells it (default Spanish, so the texts below stay Spanish)
  locale?: string
}

function engine(on: On, state: Disk) {
  on('env.get', (_, e) => ({
    value: e.name === 'USERPROFILE' ? 'C:/home' : e.name === 'LC_ALL' ? (state.locale ?? 'es_CO.UTF-8') : undefined,
  }))
  on('fs.read', (_, e) => {
    if (slashes(e.path) === `${ROOT}/${state.pendingDir ?? PROJECT}/pending.json` && state.pending !== null) {
      return { value: JSON.stringify({ consumed: state.pending.consumed, checkpointFile: state.pending.checkpointFile }) }
    }

    if (state.shared !== undefined && slashes(e.path) === `${ROOT}/${state.shared.hash}/state.json`) {
      return { value: JSON.stringify(state.shared.json) }
    }

    // no config.json: the bar falls back to its defaults
    throw new Error('ENOENT')
  })
  on('fs.list', (_, e) => {
    // the root lists this project and the one holding the pending, so a bar
    // that wandered across folders would find another project's checkpoint
    if (slashes(e.path) === ROOT) {
      return {
        value: [PROJECT, state.pendingDir ?? PROJECT].map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })),
      }
    }

    if (slashes(e.path) !== `${ROOT}/${state.pendingDir ?? PROJECT}`) {
      return { value: [] }
    }

    return {
      value:
        state.pending === null
          ? []
          : [{ name: 'pending.json', kind: 'file', size: 10, mtimeMs: state.pending.mtimeMs, isLink: false }],
    }
  })
  on('command.list', () => ({
    value: [{ name: 'continuity-checkpoint', description: 'checkpoint', source: 'user' }],
  }))
  on('command.run', (_, e) => {
    state.ran.push(e.command)

    return { text: '' }
  })
  on('prompt.submit', () => ({ drop: 'test' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: state.sessionId ?? 's1' }))
  on('session.cwd', () => ({ value: state.cwd ?? '/' }))
  on('fs.write', (_, e) => {
    state.writes?.push(slashes(e.path))

    return { value: undefined }
  })
  on('fs.stat', (_, e) => {
    if (state.shared?.transcriptMtime !== undefined && slashes(e.path) === 'C:/home/t.jsonl') {
      return { value: { kind: 'file', size: 1, mtimeMs: state.shared.transcriptMtime, isLink: false } }
    }

    throw new Error('ENOENT')
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('clock.now', () => ({ value: Date.now() }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  // the engine's own band beneath the plugin
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
}

async function startWithUsage($: Engine) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    context: { tokens: 150_000, window: 1_000_000, percent: 15 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 40 }],
    changed: [],
  })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
}

test('the countdown shows a subscription ttl after the first turn', async ($, on) => {
  engine(on, { pending: null, ran: [] })
  await startWithUsage($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché 60 min/ }))?.text).toBe('Caché 60 min')
  await ui.unmount()
})

test('Limpiar y seguir never appears, and /clear never runs, without a fresh unconsumed checkpoint', async ($, on) => {
  const state: { pending: Pending; ran: string[] } = {
    // a leftover from an earlier resume: consumed, so the next session would ignore it
    pending: { consumed: true, checkpointFile: 'C:/home/old.md', mtimeMs: Date.now() + 5_000 },
    ran: [],
  }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'handoff' })
  await ui.unmount()
  expect(state.ran).toEqual(['continuity-checkpoint'])

  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeUndefined()
  expect(await ui.find({ key: 'handoff' })).toBeDefined()
  await ui.unmount()
  expect(state.ran).toEqual(['continuity-checkpoint'])
})

for (const [name, pending] of [
  // an unconsumed pending from an earlier handoff: /clear would drop newer work
  ['older than the handoff', { consumed: false, checkpointFile: 'C:/home/old.md', mtimeMs: Date.now() - 60_000 }],
  ['naming no checkpoint file', { consumed: false, checkpointFile: null, mtimeMs: Date.now() + 5_000 }],
] as const) {
  test(`a pending ${name} never offers Limpiar y seguir`, async ($, on) => {
    const state: { pending: Pending; ran: string[] } = { pending: { ...pending }, ran: [] }
    engine(on, state)
    await startWithUsage($)

    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await ui.press({ key: 'handoff' })
    await ui.unmount()
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ key: 'clear' })).toBeUndefined()
    await ui.unmount()
    expect(state.ran).toEqual(['continuity-checkpoint'])
  })
}

test('a fresh checkpoint turns the button into Limpiar y seguir, which runs /clear', async ($, on) => {
  const state: { pending: Pending; ran: string[] } = { pending: null, ran: [] }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'handoff' })
  await ui.unmount()

  state.pending = { consumed: false, checkpointFile: 'C:/home/new.md', mtimeMs: Date.now() + 5_000 }
  await $.turn.complete({ answer: 'saved', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'clear' })
  await ui.unmount()
  expect(state.ran).toEqual(['continuity-checkpoint', 'clear'])
})

test('a new session forgets the old countdown and any handoff in flight', async ($, on) => {
  const state: { pending: Pending; ran: string[] } = { pending: null, ran: [] }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'handoff' })
  await ui.unmount()
  state.pending = { consumed: false, checkpointFile: 'C:/home/new.md', mtimeMs: Date.now() + 5_000 }
  await $.turn.complete({ answer: 'saved', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  // the person runs /clear by hand: a new session starts, Guardian resumes it
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Caché/ })).toBeUndefined()
  await ui.unmount()
})

test("the folder hash matches Guardian's lib/paths.js projectHash", async () => {
  // reference values from lib/paths.js projectHash on Windows (absolute paths,
  // which Claude Code always hands both the hooks and the bar)
  const sep = String.fromCharCode(92)
  expect(await projectHash(['C:', 'Users', 'dev', 'project'].join(sep))).toBe('5127cba44e34')
  expect(await projectHash(['C:', 'Users', 'dev', 'project', 'guardian'].join(sep))).toBe('61e287e92c9c')
  // spelled the way path.resolve would not: forward slashes, a trailing separator
  expect(await projectHash('C:/Users/dev/project/')).toBe('5127cba44e34')
  expect(await projectHash(['C:', 'Users', 'dev', 'project', ''].join(sep))).toBe('5127cba44e34')
})

test('an API-key session (no rate limits from the engine) shows 5 min from the shared answer', async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: { sessionId: 's1', subscription: false, subscriptionFrom: 'api-env', lastActivityAt: new Date().toISOString() },
    },
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 5 min')
  await ui.unmount()
})

test("the engine's rate limits beat a stored api-env answer, as in the status line (key exported but declined)", async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: { sessionId: 's1', subscription: false, subscriptionFrom: 'api-env', lastActivityAt: new Date().toISOString() },
    },
  })
  await startWithUsage($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 60 min')
  await ui.unmount()
})

test("a false that is not an API setting does not beat the engine's rate limits", async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: { sessionId: 's1', subscription: false, subscriptionFrom: 'no-login', lastActivityAt: new Date().toISOString() },
    },
  })
  await startWithUsage($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 60 min')
  await ui.unmount()
})

test('the bar counts from the stored activity like the host: a newer transcript mtime no longer beats it', async ($, on) => {
  const twentyAgo = Date.now() - 20 * 60_000
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: {
        sessionId: 's1',
        subscription: true,
        subscriptionFrom: 'login',
        lastActivityAt: new Date(twentyAgo - 5 * 60_000).toISOString(),
        transcriptPath: 'C:/home/t.jsonl',
      },
      transcriptMtime: twentyAgo,
    },
  })
  // no turn in this conversation yet: only the shared answer can give 40
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  // lib/cache-clock.js cacheStatus on the same inputs: the stored time wins,
  // ceil((twentyAgo - 5 min + 60 min - now) / 1 min) = 35 (the mtime would give 40)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 35 min')
  await ui.unmount()
})

test('the transcript mtime is only the fallback when no hook stored an activity', async ($, on) => {
  const twentyAgo = Date.now() - 20 * 60_000
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: { sessionId: 's1', subscription: true, subscriptionFrom: 'login', transcriptPath: 'C:/home/t.jsonl' },
      transcriptMtime: twentyAgo,
    },
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 40 min')
  await ui.unmount()
})

test("another session wrote the folder's state last: the bar reads its own entry in the per-session map", async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      json: {
        sessionId: 'other',
        subscription: true,
        lastActivityAt: new Date().toISOString(),
        cacheSessions: { s1: { subscription: true, lastActivityAt: new Date(Date.now() - 20 * 60_000).toISOString() } },
      },
    },
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 40 min')
  await ui.unmount()
})

test('a turn that just ended beats a lagging state.json (the cache was used right then)', async ($, on) => {
  const twentyAgo = Date.now() - 20 * 60_000
  engine(on, {
    pending: null,
    ran: [],
    shared: {
      hash: await projectHash('/'),
      // no transcript to stat: only the stale stored time
      json: { sessionId: 's1', subscription: true, subscriptionFrom: 'login', lastActivityAt: new Date(twentyAgo).toISOString() },
    },
  })
  // startWithUsage ends a main turn now: reading the state alone would show 40
  await startWithUsage($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 60 min')
  await ui.unmount()
})

test("another session's state in the same folder is ignored", async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    // were it read, this would show "Caché 40 min"
    shared: {
      hash: await projectHash('/'),
      json: { sessionId: 'other', subscription: true, subscriptionFrom: 'login', lastActivityAt: new Date(Date.now() - 20 * 60_000).toISOString() },
    },
  })
  // no turn and no rate limits of its own: only a shared answer could draw a countdown
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Caché/ })).toBeUndefined()
  await ui.unmount()
})

const MEASURE_SUB = {
  context: { tokens: 150_000, window: 1_000_000, percent: 15 },
  rateLimits: [{ kind: 'five_hour', percentUsed: 41 }],
  changed: [],
}

test("the engine's rate limits leave Guardian one note per session and folder", async ($, on) => {
  const state: Disk = { pending: null, ran: [], writes: [] }
  engine(on, state)
  await startWithUsage($) // first measure: the note
  await $.session.measure(MEASURE_SUB) // same session and folder: no second write
  expect(state.writes).toEqual([`${ROOT}/${PROJECT}/rate-limits-s1.json`])

  // a cd: the new folder gets its own note
  state.cwd = '/moved'
  await $.session.measure(MEASURE_SUB)
  // a /clear: a new session id, its own note
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  state.sessionId = 's2'
  await $.session.measure(MEASURE_SUB)

  const moved = await projectHash('/moved')
  expect(state.writes).toEqual([
    `${ROOT}/${PROJECT}/rate-limits-s1.json`,
    `${ROOT}/${moved}/rate-limits-s1.json`,
    `${ROOT}/${moved}/rate-limits-s2.json`,
  ])
})

test("no note when Guardian's status line already recorded the proof", async ($, on) => {
  const state: Disk = {
    pending: null,
    ran: [],
    writes: [],
    shared: {
      hash: PROJECT,
      json: { sessionId: 's1', subscriptionSessions: ['s1'], subscription: true, lastActivityAt: new Date().toISOString() },
    },
  }
  engine(on, state)
  await startWithUsage($) // measure reads the shared answer first, then sees it proven
  await $.session.measure(MEASURE_SUB)

  expect(state.writes).toEqual([])
})

test('no note for an empty session id (the hooks would never read it)', async ($, on) => {
  const state: Disk = { pending: null, ran: [], writes: [], sessionId: '' }
  engine(on, state)
  await startWithUsage($)

  expect(state.writes).toEqual([])
})

test('the note name matches lib/paths.js rateLimitsProofPath for unsafe ids', () => {
  // the same expectation tests/lib/one-signal.test.js holds for the Node side
  const sep = String.fromCharCode(92)
  expect(proofNoteName(['..', '..', 'evil'].join('/') + sep + 'id:1')).toBe('rate-limits-______evil_id_1.json')
  expect(proofNoteName('x'.repeat(150))).toBe(`rate-limits-${'x'.repeat(100)}.json`)
})

test('no note without rate limits from the engine (API key)', async ($, on) => {
  const state: Disk = { pending: null, ran: [], writes: [] }
  engine(on, state)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  expect(state.writes).toEqual([])
})

test("the shared answer follows the session's current folder too", async ($, on) => {
  engine(on, {
    pending: null,
    ran: [],
    cwd: '/moved',
    shared: {
      hash: await projectHash('/moved'),
      json: { sessionId: 's1', subscription: true, subscriptionFrom: 'login', lastActivityAt: new Date(Date.now() - 20 * 60_000).toISOString() },
    },
  })
  // started in '/', now in '/moved': no turn and no rate limits, so only that folder's state can draw
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({ context: { tokens: 20_000, window: 1_000_000, percent: 2 }, rateLimits: [], changed: [] })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Caché [0-9]+ min/ }))?.text).toBe('Caché 40 min')
  await ui.unmount()
})

test('a session that moved to another folder finds its checkpoint where /continuity-checkpoint wrote it', async ($, on) => {
  const state: Disk = { pending: null, ran: [], pendingDir: await projectHash('/moved'), cwd: '/' }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'handoff' })
  await ui.unmount()

  // the checkpoint turn ran after a cd: the command wrote under the new cwd
  state.cwd = '/moved'
  state.pending = { consumed: false, checkpointFile: 'C:/home/moved.md', mtimeMs: Date.now() + 5_000 }
  await $.turn.complete({ answer: 'saved', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeDefined()
  await ui.unmount()
})

test('after /clear the old countdown is gone (no session.start fires for it)', async ($, on) => {
  engine(on, { pending: null, ran: [] })
  await startWithUsage($)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Caché/ })).toBeUndefined()
  await ui.unmount()
})

test("another project's fresh checkpoint never offers Limpiar y seguir here", async ($, on) => {
  const state: Disk = { pending: null, ran: [], pendingDir: 'another-project' }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'handoff' })
  await ui.unmount()
  state.pending = { consumed: false, checkpointFile: 'C:/home/other.md', mtimeMs: Date.now() + 5_000 }
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'clear' })).toBeUndefined()
  await ui.unmount()
})

async function barText($: Engine, rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]): Promise<string> {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    context: { tokens: 150_000, window: 1_000_000, percent: 15.4 },
    rateLimits,
    changed: [],
  })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const text = (await ui.find({ type: 'Text', text: /Contexto/ }))?.text ?? ''
  await ui.unmount()

  return text
}

test('a window that already reset stops showing its old percent', async ($, on) => {
  engine(on, { pending: null, ran: [] })
  const past = new Date(Date.now() - 60_000).toISOString()
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const text = await barText($, [
    { kind: 'five_hour', percentUsed: 95, resetsAt: past },
    { kind: 'seven_day', percentUsed: 70, resetsAt: future },
  ])

  expect(text).toContain('5 h —')
  expect(text).not.toContain('95%')
  expect(text).toContain('Semana 70%')
})

test('the windows show whole percents and the context is not mistaken for quota', async ($, on) => {
  engine(on, { pending: null, ran: [] })
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const text = await barText($, [
    { kind: 'five_hour', percentUsed: 40.4, resetsAt: future },
    { kind: 'seven_day', percentUsed: 69.6, resetsAt: future },
  ])

  expect(text).toContain('5 h 40%')
  expect(text).toContain('Semana 70%')
  expect(text).toContain('Contexto 150k (15% lleno)')
})

// The same bar in English: any locale that is not es* (the texts are in ./i18n.ts).
test('with an English locale the bar speaks English, with the same numbers', async ($, on) => {
  engine(on, { pending: null, ran: [], locale: 'en_US.UTF-8' })
  const future = new Date(Date.now() + 3_600_000).toISOString()
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    context: { tokens: 150_000, window: 1_000_000, percent: 15.4 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 40.4, resetsAt: future },
      { kind: 'seven_day', percentUsed: 69.6, resetsAt: future },
    ],
    changed: [],
  })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Cache [0-9]+ min/ }))?.text).toBe('Cache 60 min')
  const text = (await ui.find({ type: 'Text', text: /Context/ }))?.text ?? ''
  await ui.unmount()

  expect(text).toContain('5h 40%')
  expect(text).toContain('Weekly 70%')
  expect(text).toContain('Context 150k (15% full)')
  expect(text).not.toMatch(/Contexto|Semana|lleno/)
})

test('with a non-Spanish locale the handoff cycle works the same, with English buttons', async ($, on) => {
  const state: { pending: Pending; ran: string[]; locale: string } = { pending: null, ran: [], locale: 'fr_FR.UTF-8' }
  engine(on, state)
  await startWithUsage($)

  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ key: 'handoff' }))?.props?.label).toBe('Handoff')
  await ui.press({ key: 'handoff' })
  await ui.unmount()

  state.pending = { consumed: false, checkpointFile: 'C:/home/new.md', mtimeMs: Date.now() + 5_000 }
  await $.turn.complete({ answer: 'saved', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })

  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ key: 'clear' }))?.props?.label).toBe('Clear and continue')
  await ui.press({ key: 'clear' })
  await ui.unmount()
  expect(state.ran).toEqual(['continuity-checkpoint', 'clear'])
})

test('es-* locales pick Spanish, anything else English; C and POSIX defer to the next source', () => {
  expect(['es', 'es_CO.UTF-8', 'es-MX', 'ES_ES@euro'].map(langOf)).toEqual(['es', 'es', 'es', 'es'])
  expect(['en_US.UTF-8', 'fr', 'pt-BR', 'est'].map(langOf)).toEqual(['en', 'en', 'en', 'en'])
  expect([undefined, '', 'C', 'POSIX', 'C.UTF-8', 'c.utf8', 'POSIX@x'].map(langOf)).toEqual([null, null, null, null, null, null, null])
})

// detectLang with a fake env and a pinned runtime locale (Windows has no LC_ALL/LANG: Intl decides)
async function langWith(env: Record<string, string | undefined>, runtimeLocale: string): Promise<string> {
  // biome-ignore lint/suspicious/noExplicitAny: detectLang only uses $.env.get
  return detectLang({ env: { get: async (name: string) => env[name] } } as any, () => runtimeLocale)
}

test('without LC_ALL/LC_MESSAGES/LANG (Windows) the runtime locale decides', async () => {
  expect(await langWith({}, 'es-CO')).toBe('es')
  expect(await langWith({}, 'en-US')).toBe('en')
})

test('LC_ALL wins over LANG, and C.UTF-8 defers to the next source', async () => {
  expect(await langWith({ LC_ALL: 'en_US.UTF-8', LANG: 'es_CO.UTF-8' }, 'es-CO')).toBe('en')
  expect(await langWith({ LC_ALL: 'C.UTF-8', LANG: 'es_CO.UTF-8' }, 'en-US')).toBe('es')
  expect(await langWith({ LC_MESSAGES: 'es_MX.UTF-8', LANG: 'en_US.UTF-8' }, 'en-US')).toBe('es')
})

test('with no runtime locale given, the one of the system decides', async () => {
  const system = langOf(Intl.DateTimeFormat().resolvedOptions().locale) ?? 'en'
  // biome-ignore lint/suspicious/noExplicitAny: detectLang only uses $.env.get
  expect(await detectLang({ env: { get: async () => undefined } } as any)).toBe(system)
})

test('the English messages of the handoff and of the cache are pinned', () => {
  const en = TEXTS.en
  expect(en.rebill(true, '150k')).toBe('The next message will re-bill 150k tokens')
  expect(en.rebill(false, '150k')).toBe('If it expires, the next message will re-bill 150k tokens')
  expect(en.cacheWarning(5)).toBe('Cache has 5 min left. Send a message to keep it alive, or do the handoff.')
  expect(en.noCheckpoint).toBe("No pending checkpoint to load, so I didn't clear the session. Press Handoff again.")
  expect(en.clearFailed).toBe("Couldn't clear automatically. Run /clear: Guardian resumes from the checkpoint on its own.")
})
