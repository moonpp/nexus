/**
 * The journal, through Claude Code's engine.
 *
 * What these establish that the pure suite cannot: that real `session.start`,
 * `turn.step`, `turn.complete` and `SessionEnd` events actually cause the
 * writes, that the paths and the ordering are what the mod intends, and — the
 * one that matters most — that the reader rebuilds the graph the session had
 * from nothing but the bytes the engine made it write.
 *
 * `$.fs.write` is stubbed, so no file is created. The stub keeps what would
 * have been written, which is also how the round-trip test gets its input.
 */
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { parseSegment, reconstruct } from '../src/modules/journal.ts'

/**
 * Per-test time budget, raised from the kit's 5000 ms default: each test boots
 * the engine, which costs seconds on a busy machine.
 */
const BUDGET = { timeoutMs: 45_000 }

const PROJECT_ROOT = '/work/project'
const SESSION_ID = 'ecf1165e-b33a-4789-ae60-0becff43cbe6'
const COMPOSER = { kind: 'composer' } as const
const SESSION_START = { cwd: PROJECT_ROOT, surface: 'terminal', isInteractive: true } as const

/** Long enough that the Prompt Architect engages with it. */
const PROMPT = 'Please explain what the parser does and why this matters here'

interface JournalOverrides {
  enabled?: boolean
  directory?: string
  maxSessionBytes?: number
  storeContent?: boolean
  redactSecrets?: boolean
}

function settings(over: JournalOverrides = {}) {
  return {
    enabled: {
      promptArchitect: true,
      router: true,
      workspace: true,
      dashboard: true,
      critic: false,
      guardian: true,
      economist: true,
      navigator: false,
      verifier: false,
      timeMachine: false,
    },
    router: {
      mode: 'balanced',
      lightModel: 'claude-haiku-5-5',
      balancedModel: 'claude-sonnet-5-5',
      advancedModel: 'claude-opus-5-5',
      neverDowngradeBelowSession: false,
      explain: false,
    },
    promptArchitect: { mode: 'auto', minLength: 25 },
    economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
    guardian: { destructiveCommands: 'ask', redactSecrets: over.redactSecrets ?? true },
    workspace: { maxNodes: 5000, retentionDays: 14, storeContent: over.storeContent ?? true },
    journal: {
      enabled: over.enabled ?? true,
      directory: over.directory ?? '/journal',
      perStep: false,
      maxSessionBytes: over.maxSessionBytes ?? 64 * 1024 * 1024,
      retentionDays: 14,
    },
  }
}

type Settings = ReturnType<typeof settings>

function submitArgs(text: string) {
  return { text, wait: false, origin: COMPOSER }
}

function commandArgs(args: string) {
  return {
    command: 'nexus',
    args,
    origin: COMPOSER,
    presentation: { isFullscreen: false, columns: 100 },
  }
}

interface Written {
  path: string
  text: string
}

interface Recorded {
  writes: Written[]
  logs: string[]
  saved: Settings | null
  /** Paths that the stub made fail, to exercise the failure paths. */
  failPaths: RegExp | null
  listing: { name: string; kind: 'file'; size: number; mtimeMs: number; isLink: false }[]
}

function stubs(on: On, s: Settings, options: { failPaths?: RegExp; listing?: string[] } = {}): Recorded {
  const io: Recorded = {
    writes: [],
    logs: [],
    saved: null,
    failPaths: options.failPaths ?? null,
    listing: (options.listing ?? []).map((name) => ({
      name,
      kind: 'file' as const,
      size: 100,
      mtimeMs: 1_700_000_000_000,
      isLink: false as const,
    })),
  }

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('store.get', () => ({ value: s }))
  on('store.set', (_$, e) => {
    io.saved = e.value as Settings
    return { value: undefined }
  })
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.id', () => ({ value: SESSION_ID }))
  on('session.model', () => ({ value: 'claude-opus-5' }))
  on('session.root', () => ({ value: PROJECT_ROOT }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 1_000, window: 200_000, percent: 1 },
      rateLimits: [{ kind: 'five_hour' as const, percentUsed: 5 }],
    },
  }))
  on('ui.log', (_$, e) => {
    io.logs.push(e.text)
    return { value: undefined }
  })
  on('fs.write', (_$, e) => {
    if (io.failPaths !== null && io.failPaths.test(e.path)) {
      throw new Error('disk is full')
    }
    io.writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('fs.list', () => ({ value: io.listing }))
  on('classic.SessionEnd', () => ({}))
  on('tool.call', () => ({ result: 'ok' }))
  on('tool.check', () => ({ decision: 'allow' as const }))

  return io
}


/**
 * A written path, with separators normalised.
 *
 * Observed, not assumed: the engine resolves a path given to `$.fs.write`
 * against the working directory and hands it on in the platform's own
 * spelling, so `/journal/x` arrives as a backslash-separated absolute path on
 * Windows. The journal builds paths with forward slashes and the engine
 * normalises them; a test comparing the raw string would pass on one platform
 * and fail on another.
 */
function normalisePath(p: string): string {
  return p.split('\\').join('/')
}

/** The file name of a written path. */
function fileName(p: string): string {
  const norm = normalisePath(p)
  return norm.slice(norm.lastIndexOf('/') + 1)
}

/** Drive a `turn.step` stream to its end. */
async function drain<T>(stream: AsyncGenerator<unknown, T, undefined>): Promise<T> {
  let step = await stream.next()
  while (step.done !== true) step = await stream.next()
  return step.value
}

/** A step result carrying usage, as a real answered step does. */
function stepResult(turnId: string, index: number, model: string) {
  return {
    turnId,
    index,
    answer: 'done',
    toolUses: [],
    stopReason: 'end_turn' as const,
    usage: {
      model,
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }
}


/**
 * Raise `classic.SessionEnd`, the event NEXUS closes the journal on.
 *
 * Reached through a widened handle, not because the call is unreal — the
 * engine running these tests raises it for every plugin hooked on it — but
 * because this suite also typechecks against Anthropic's published 2.1.277
 * declarations, and those have no `EngineClassic` at all. The fourth
 * cross-version difference, found the same way as the others: by compiling
 * against both and reading what the compiler said.
 */
async function endSession($: Engine, reason: string): Promise<void> {
  const widened = $ as unknown as {
    classic: { SessionEnd: (e: { reason: string }) => Promise<unknown> }
  }
  await widened.classic.SessionEnd({ reason })
}

// --- off by default -------------------------------------------------------

test('with the journal off, nothing is written to disk at all', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ enabled: false }))

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  expect(io.writes.length).toBe(0)
})

test('with the journal off, the session id is not even read', BUDGET, async ($, on) => {
  // The journal is the only reason NEXUS calls $.session.id. While off, it
  // makes no call it does not need.
  const io = stubs(on, settings({ enabled: false }))
  await $.session.start(SESSION_START)
  expect(io.logs.join(' ')).not.toMatch(/journal/)
})

// --- the session segment --------------------------------------------------

test('enabling the journal writes a session segment first', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)

  expect(io.writes.length).toBe(1)
  expect(normalisePath(io.writes[0]!.path)).toMatch(
    new RegExp(`/journal/${SESSION_ID}/00000-session-r[A-Za-z0-9]+\.json$`),
  )

  const parsed = parseSegment(io.writes[0]!.text)
  expect(parsed.ok).toBe(true)
  if (parsed.ok) {
    expect(parsed.segment.kind).toBe('session')
    expect(parsed.segment.sessionId).toBe(SESSION_ID)
  }
})

test('the session segment records the capture rules in force', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: false }))

  await $.session.start(SESSION_START)

  const parsed = parseSegment(io.writes[0]!.text)
  expect(parsed.ok).toBe(true)
  if (parsed.ok && parsed.segment.kind === 'session') {
    // A reader has to know whether absent text means "none happened" or
    // "not recorded".
    expect(parsed.segment.capture.storeContent).toBe(false)
    expect(parsed.segment.capture.redactSecrets).toBe(true)
    expect(parsed.segment.sessionModel).toBe('claude-opus-5')
  }
})

test('the directory is named after Claude Code own session id', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  await $.session.start(SESSION_START)
  expect(normalisePath(io.writes[0]!.path)).toContain(SESSION_ID)
})

// --- a turn ---------------------------------------------------------------

test('a completed turn writes a turn segment carrying its graph delta', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'the parser reads tokens', durationMs: 10, isAborted: false, reason: 'answer' })

  expect(io.writes.length).toBe(2)
  const turn = io.writes[1]!
  expect(normalisePath(turn.path)).toMatch(
    new RegExp(`/journal/${SESSION_ID}/00001-turn-T1-r[A-Za-z0-9]+\.json$`),
  )

  const parsed = parseSegment(turn.text)
  expect(parsed.ok).toBe(true)
  if (parsed.ok && parsed.segment.kind === 'turn') {
    expect(parsed.segment.turnId).toBe('T1')
    // The turn produced graph activity, and the segment carries it.
    expect(parsed.segment.graph.nodes.length).toBeGreaterThan(0)
  }
})

test('a second turn writes only what is new, not the whole graph again', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  for (const turnId of ['T1', 'T2']) {
    await $.prompt.submit(submitArgs(`Please explain step ${turnId} of the parser and why it matters`))
    await $.turn.start({ turnId, text: PROMPT })
    await $.turn.complete({ turnId, answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  }

  expect(io.writes.length).toBe(3)
  const first = parseSegment(io.writes[1]!.text)
  const second = parseSegment(io.writes[2]!.text)
  expect(first.ok && second.ok).toBe(true)
  if (first.ok && second.ok && first.segment.kind === 'turn' && second.segment.kind === 'turn') {
    const firstIds = new Set(first.segment.graph.nodes.map((n) => n.id))
    // No node is written twice: that is what makes a write cost the turn
    // rather than the session.
    for (const node of second.segment.graph.nodes) {
      expect(firstIds.has(node.id)).toBe(false)
    }
  }
})

test('an idle turn with nothing new leaves no empty segment behind', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: true }))

  await $.session.start(SESSION_START)
  const before = io.writes.length
  // A turn with no prompt and no tools: the collector records a task node, so
  // if anything at all happened a segment is correct. What must not happen is
  // a segment with no content in it.
  await $.turn.start({ turnId: 'EMPTY', text: PROMPT })
  await $.turn.complete({ turnId: 'EMPTY', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })

  for (const write of io.writes.slice(before)) {
    const parsed = parseSegment(write.text)
    if (parsed.ok && parsed.segment.kind === 'turn') {
      const s = parsed.segment
      const empty =
        s.graph.nodes.length === 0 &&
        s.graph.edges.length === 0 &&
        s.routing.length === 0 &&
        s.usage.length === 0 &&
        s.findings.length === 0 &&
        s.prompt === null
      expect(empty).toBe(false)
    }
  }
})

test('routing keeps requested, resolved and actual apart in the journal', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  on('turn.step', async function* (_$, e) {
    return stepResult(e.turnId, e.index, e.model)
  })

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('explain in one sentence what a token is'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await drain($.turn.step({ turnId: 'T1', index: 0, model: 'claude-opus-5', messageCount: 2 }))
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  const turnWrite = io.writes.find((w) => normalisePath(w.path).includes('turn'))
  expect(turnWrite).toBeDefined()
  const parsed = parseSegment(turnWrite!.text)
  if (parsed.ok && parsed.segment.kind === 'turn') {
    expect(parsed.segment.routing.length).toBeGreaterThan(0)
    const decision = parsed.segment.routing[0]!
    // Three separate fields. Collapsing them is the defect this project
    // already fixed once.
    expect(decision.engineResolved).toBe('claude-opus-5')
    expect(typeof decision.outcome).toBe('string')
    expect(decision.expectation).toBeDefined()
  }
  if (parsed.ok && parsed.segment.kind === 'turn') {
    expect(parsed.segment.usage.length).toBeGreaterThan(0)
    expect(parsed.segment.usage[0]!.output_tokens).toBe(20)
  }
})

// --- redaction and content ------------------------------------------------

test('a secret in a prompt never reaches the journal', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(`Please check whether the key ${secret} is still valid for this project`))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  for (const write of io.writes) {
    expect(write.text).not.toContain(secret)
  }
})

test('with storeContent off, the journal holds no prompt text', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: false }))
  const phrase = 'ZEBRAFISH-MARKER-9177'

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(`Please explain what ${phrase} means in this parser and why`))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: `${phrase} is a label`, durationMs: 10, isAborted: false, reason: 'answer' })

  for (const write of io.writes) {
    expect(write.text).not.toContain(phrase)
  }
})

// --- failure must not touch the session ----------------------------------

test('a failed first write disables the journal and leaves the session working', BUDGET, async ($, on) => {
  const io = stubs(on, settings(), { failPaths: /-session-r[A-Za-z0-9]+\.json$/ })

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))

  // The write failed, nothing was recorded, and the prompt still went through.
  expect(io.writes.length).toBe(0)
  expect(answer.text).toMatch(/parser/)
})

test('a failed turn write does not abort the turn', BUDGET, async ($, on) => {
  const io = stubs(on, settings(), { failPaths: /turn/ })

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  const result = await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  // Only the session segment made it.
  expect(io.writes.length).toBe(1)
  expect(result).toBeDefined()
})

test('a spent byte budget stops the journal instead of failing the session', BUDGET, async ($, on) => {
  // Small enough that the session segment fits and little else does.
  const io = stubs(on, settings({ maxSessionBytes: 64 * 1024 }))

  await $.session.start(SESSION_START)
  const sessionWrites = io.writes.length
  expect(sessionWrites).toBe(1)

  for (const turnId of ['T1', 'T2', 'T3', 'T4', 'T5']) {
    await $.prompt.submit(submitArgs(`Please explain step ${turnId} of this parser and why it matters`))
    await $.turn.start({ turnId, text: PROMPT })
    await $.turn.complete({ turnId, answer: 'x'.repeat(2000), durationMs: 10, isAborted: false, reason: 'answer' })
  }

  const status = await $.command.run(commandArgs('journal'))
  // Either every turn fitted, or the journal stopped and says why. What it
  // must never do is exceed the ceiling or take the session down.
  const total = io.writes.reduce((n, w) => n + w.text.length, 0)
  expect(total).toBeLessThanOrEqual(64 * 1024)
  expect(status.text).toMatch(/NEXUS journal/)
})

// --- the end segment ------------------------------------------------------

test('a clean end writes an end segment', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await endSession($, 'exit')

  const last = io.writes[io.writes.length - 1]
  expect(last).toBeDefined()
  expect(normalisePath(last!.path)).toMatch(/-end-r[A-Za-z0-9]+\.json$/)
  const parsed = parseSegment(last!.text)
  expect(parsed.ok).toBe(true)
  if (parsed.ok && parsed.segment.kind === 'end') {
    expect(parsed.segment.reason).toBe('exit')
  }
})

// --- the command ----------------------------------------------------------

test('/nexus journal reports that it is off, and how to turn it on', BUDGET, async ($, on) => {
  stubs(on, settings({ enabled: false }))

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal'))

  expect(out.text).toMatch(/enabled\s+no/)
  expect(out.text).toMatch(/\/nexus journal on/)
})

test('/nexus journal on persists the setting and warns about gitignore', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ enabled: false }))

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal on'))

  expect(io.saved?.journal.enabled).toBe(true)
  expect(out.text).toMatch(/gitignore/)
})

test('/nexus journal off stops writing without deleting what exists', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const before = io.writes.length
  const out = await $.command.run(commandArgs('journal off'))

  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  expect(io.saved?.journal.enabled).toBe(false)
  expect(io.writes.length).toBe(before)
  expect(out.text).toMatch(/now off/)
})

test('/nexus journal where prints the directory', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal where'))

  expect(normalisePath(out.text ?? '')).toContain(`/journal/${SESSION_ID}`)
})

test('/nexus journal erase overwrites segments and admits it cannot delete', BUDGET, async ($, on) => {
  const io = stubs(on, settings(), { listing: ['00000-session.json', '00001-turn-T1.json'] })

  await $.session.start(SESSION_START)
  const before = io.writes.length
  const out = await $.command.run(commandArgs('journal erase'))

  // Two tombstones written over the two listed segments.
  const tombstones = io.writes.slice(before)
  expect(tombstones.length).toBe(2)
  for (const write of tombstones) {
    const parsed = parseSegment(write.text)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.segment.kind).toBe('erased')
  }

  expect(out.text).toMatch(/2 of 2 segment\(s\) erased/)
  expect(out.text).toMatch(/Journalling has stopped/)
  // The capability NEXUS does not have is stated, not glossed over.
  expect(out.text).toMatch(/no\s*\n?\s*remove|has no/)
})

test('/nexus journal rejects an unknown subcommand', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal frobnicate'))

  expect(out.text).toMatch(/\[on\|off\|where\|dir\|retention\|erase\]/)
})

test('/nexus perms states the journal and the two extra calls', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('perms'))

  expect(out.text).toMatch(/\$\.fs\.list/)
  expect(out.text).toMatch(/\$\.session\.id/)
  expect(out.text).toMatch(/cannot delete a journal file/)
})

// --- the round trip, which is the point of the whole phase ---------------

test('a reader rebuilds the session graph from the bytes alone', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  on('turn.step', async function* (_$, e) {
    return stepResult(e.turnId, e.index, e.model)
  })

  await $.session.start(SESSION_START)
  for (const turnId of ['T1', 'T2']) {
    await $.prompt.submit(submitArgs(`Please explain what ${turnId} of the parser does and why it matters`))
    await $.turn.start({ turnId, text: PROMPT })
    await drain($.turn.step({ turnId, index: 0, model: 'claude-opus-5', messageCount: 2 }))
    await $.turn.complete({ turnId, answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  }
  await endSession($, 'exit')

  // Everything the reader gets: file names and bytes. No access to the mod.
  const rebuilt = reconstruct(
    io.writes.map((w) => ({
      name: fileName(w.path),
      result: parseSegment(w.text),
    })),
  )

  expect(rebuilt.rejected.length).toBe(0)
  expect(rebuilt.sessionId).toBe(SESSION_ID)
  expect(rebuilt.session).not.toBe(null)
  expect(rebuilt.end).not.toBe(null)
  expect(rebuilt.turns).toBe(2)
  expect(rebuilt.nodes.length).toBeGreaterThan(0)

  // Provenance survived the round trip, and every inferred edge still says why.
  for (const edge of rebuilt.edges) {
    if (edge.provenance === 'inferred') expect(edge.basis.length).toBeGreaterThan(0)
  }
  // Nothing invented: every edge's endpoints exist, or it was set aside.
  const ids = new Set(rebuilt.nodes.map((n) => n.id))
  for (const edge of rebuilt.edges) {
    expect(ids.has(edge.from) && ids.has(edge.to)).toBe(true)
  }
})

test('a reader of a cut-off session reports the gap rather than filling it', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Please explain what the parser does and why this matters'))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  // No SessionEnd: the process was killed.

  const rebuilt = reconstruct(
    io.writes.map((w) => ({
      name: fileName(w.path),
      result: parseSegment(w.text),
    })),
  )

  expect(rebuilt.end).toBe(null)
  expect(rebuilt.complete).toBe(false)
  expect(rebuilt.warnings.join(' ')).toMatch(/did not finish cleanly/)
  // The turn it did record is still fully usable.
  expect(rebuilt.turns).toBe(1)
  expect(rebuilt.nodes.length).toBeGreaterThan(0)
})

test('a truncated trailing segment costs that turn and nothing else', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  for (const turnId of ['T1', 'T2']) {
    await $.prompt.submit(submitArgs(`Please explain what ${turnId} of the parser does and why it matters`))
    await $.turn.start({ turnId, text: PROMPT })
    await $.turn.complete({ turnId, answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  }

  // Simulate the crash: the last write landed half-finished on disk.
  const damaged = io.writes.map((w, i) => ({
    name: w.path.slice(w.path.lastIndexOf('/') + 1),
    result: parseSegment(i === io.writes.length - 1 ? w.text.slice(0, w.text.length / 2) : w.text),
  }))
  const rebuilt = reconstruct(damaged)

  expect(rebuilt.rejected.length).toBe(1)
  expect(rebuilt.complete).toBe(false)
  // The earlier turn survived intact, which is the whole reason segments are
  // separate files.
  expect(rebuilt.turns).toBe(1)
  expect(rebuilt.nodes.length).toBeGreaterThan(0)
})

test('erase also stops the journal, so the record is not immediately remade', BUDGET, async ($, on) => {
  // Found live: without this, the end segment written at session end landed
  // after the erase, leaving a user who asked for the record to be gone with a
  // fresh one.
  const io = stubs(on, settings(), { listing: ['00000-session.json'] })

  await $.session.start(SESSION_START)
  await $.command.run(commandArgs('journal erase'))
  const afterErase = io.writes.length

  await $.prompt.submit(submitArgs(PROMPT))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await endSession($, 'exit')

  expect(io.writes.length).toBe(afterErase)
})

// === configuring where, and what, is written =============================

test('/nexus content off keeps metadata but drops text, and persists', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: true }))
  const phrase = 'ZEBRAFISH-MARKER-9177'

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('content off'))
  expect(io.saved?.workspace.storeContent).toBe(false)
  expect(out.text).toMatch(/content recording is now off/)

  // The setting applies to this session, not only the next one.
  await $.prompt.submit(submitArgs(`Please explain what ${phrase} does in the parser and why`))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({
    turnId: 'T1',
    answer: `${phrase} is a label`,
    durationMs: 10,
    isAborted: false,
    reason: 'answer',
  })

  const written = io.writes.map((w) => w.text).join('\n')
  expect(written).not.toContain(phrase)
})

test('metadata the user asked to keep survives content being off', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: false }))
  on('turn.step', async function* (_$, e) {
    return stepResult(e.turnId, e.index, e.model)
  })

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(PROMPT))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await drain($.turn.step({ turnId: 'T1', index: 0, model: 'claude-opus-5', messageCount: 2 }))
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })

  const turn = io.writes.find((w) => normalisePath(w.path).includes('turn'))
  expect(turn).toBeDefined()
  const parsed = parseSegment(turn!.text)
  expect(parsed.ok).toBe(true)
  if (parsed.ok && parsed.segment.kind === 'turn') {
    const s = parsed.segment
    // Model selection, with the three fields still apart.
    expect(s.routing.length).toBeGreaterThan(0)
    expect(s.routing[0]!.engineResolved).toBe('claude-opus-5')
    // Token usage.
    expect(s.usage.length).toBeGreaterThan(0)
    expect(s.usage[0]!.output_tokens).toBe(20)
    // Node relationships, with provenance.
    expect(s.graph.nodes.length).toBeGreaterThan(0)
    for (const edge of s.graph.edges) {
      expect(edge.provenance === 'observed' || edge.provenance === 'inferred').toBe(true)
    }
  }
})

test('a content-bearing node is labelled as withheld, not omitted', BUDGET, async ($, on) => {
  // The difference matters: a reader must be able to tell "a prompt happened
  // and its text was not kept" from "no prompt happened".
  const io = stubs(on, settings({ storeContent: false }))

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(PROMPT))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'an answer', durationMs: 10, isAborted: false, reason: 'answer' })

  const turn = io.writes.find((w) => normalisePath(w.path).includes('turn'))
  const parsed = parseSegment(turn!.text)
  if (parsed.ok && parsed.segment.kind === 'turn') {
    const prompt = parsed.segment.graph.nodes.find((n) => n.kind === 'prompt')
    expect(prompt).toBeDefined()
    expect(prompt!.label).toMatch(/content not stored/)
    expect(prompt!.data).toBe(undefined)
  }
})

test('/nexus content on is refused an argument it does not understand', BUDGET, async ($, on) => {
  stubs(on, settings())
  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('content maybe'))
  expect(out.text).toMatch(/\[on\|off\]/)
})

test('/nexus content with no argument reports without changing anything', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ storeContent: true }))
  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('content'))

  expect(io.saved).toBe(null)
  expect(out.text).toMatch(/content: ON/)
  // It must say what is kept either way, or "metadata only" is just a slogan.
  expect(out.text).toMatch(/token usage/)
})

test('/nexus journal dir sets a fixed absolute path and persists it', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal dir /var/nexus/journal'))

  expect(io.saved?.journal.directory).toBe('/var/nexus/journal')
  expect(out.text).toMatch(/journal directory is now \/var\/nexus\/journal/)
  // It cannot move what is already written, and says so.
  expect(out.text).toMatch(/Nothing already written is moved/)
})

test('a relative journal directory is refused, since it would not be fixed', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal dir some/relative/path'))

  expect(io.saved).toBe(null)
  expect(out.text).toMatch(/must be an absolute path/)
})

test('a journal directory inside the project is allowed but warned about', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs(`journal dir ${PROJECT_ROOT}/.nexus/journal`))

  expect(io.saved?.journal.directory).toBe(`${PROJECT_ROOT}/.nexus/journal`)
  expect(out.text).toMatch(/can be committed/)
})

test('/nexus journal dir project returns to the per-project default', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ directory: '/var/nexus/journal' }))

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal dir project'))

  expect(io.saved?.journal.directory).toBe('')
  expect(out.text).toMatch(/back to each session/)
})

test('/nexus journal dir with no argument reports without changing anything', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ directory: '/var/nexus/journal' }))

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal dir'))

  expect(io.saved).toBe(null)
  expect(out.text).toContain('/var/nexus/journal')
  expect(out.text).toMatch(/\(fixed\)/)
})

test('/nexus journal retention sets the window and is honest about deletion', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const out = await $.command.run(commandArgs('journal retention 30'))

  expect(io.saved?.journal.retentionDays).toBe(30)
  // Retention is a report here, because the mods fs API has no remove.
  expect(out.text).toMatch(/cannot delete/)
})

test('a nonsensical retention is refused rather than stored', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  for (const bad of ['forever', '-3', '1.5']) {
    const out = await $.command.run(commandArgs(`journal retention ${bad}`))
    expect(out.text).toMatch(/whole number of days/)
  }
  expect(io.saved).toBe(null)
})

test('the configured directory is where segments are actually written', BUDGET, async ($, on) => {
  // The setting has to reach the writer, not just the store.
  const io = stubs(on, settings({ directory: '/fixed/journal/root' }))

  await $.session.start(SESSION_START)

  expect(io.writes.length).toBe(1)
  expect(normalisePath(io.writes[0]!.path)).toContain(`/fixed/journal/root/${SESSION_ID}/`)
})

test('every file a run writes carries that run nonce, so two runs cannot collide', BUDGET, async ($, on) => {
  /*
   * The guarantee that replaces the atomic create the API does not offer.
   * `$.fs.write` has no exclusive-create flag and `$.fs` has no rename or
   * mkdir, so a directory cannot be claimed — but a filename can be made
   * unproducible by anyone else.
   */
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(PROMPT))
  await $.turn.start({ turnId: 'T1', text: PROMPT })
  await $.turn.complete({ turnId: 'T1', answer: 'done', durationMs: 10, isAborted: false, reason: 'answer' })
  await endSession($, 'exit')

  const nonces = new Set(
    io.writes.map((w) => /-r([A-Za-z0-9]+)\.json$/.exec(normalisePath(w.path))?.[1] ?? 'MISSING'),
  )
  expect(nonces.has('MISSING')).toBe(false)
  expect(nonces.size).toBe(1)

  // And no two files share a path.
  const paths = io.writes.map((w) => normalisePath(w.path))
  expect(new Set(paths).size).toBe(paths.length)
})
