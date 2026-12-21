/**
 * Model routing through the real engine, after the alias failure of
 * 2026-10-09.
 *
 * The bug: NEXUS routed a simple prompt to the light tier, configured as the
 * alias `haiku`. The engine answered
 *
 *     [claude-code:unrecognized_model] {"model":"haiku","query_source":"sdk"}
 *
 * failed the step, and retried at the next index on a fallback model
 * (claude-opus-5 then claude-opus-4-8). NEXUS recorded only `toModel: haiku`,
 * which read as a successful cheaper route.
 *
 * These tests cover the three parts of the fix at the event level: the alias
 * is never requested, a stored alias is repaired on load, and the model that
 * actually answered is recorded separately from the one requested.
 *
 * STATUS: executed and passing under `claude plugin test` on Claude Code
 * 2.1.295, 2026-10-09.
 */
import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

/**
 * Per-test time budget, raised from the kit's 5000 ms default.
 *
 * Each of these tests boots Claude Code's engine and loads the plugin, which
 * costs seconds rather than milliseconds when the machine is busy. On an idle
 * machine the whole suite finishes in about seven seconds; with another
 * application saturating the CPU the same tests took five to fourteen seconds
 * each and timed out, failing for a reason that had nothing to do with NEXUS.
 *
 * Raising the budget does not weaken any assertion: a test that genuinely
 * hangs still fails, just later. It only stops the suite reporting a false
 * negative when it is competing for the machine.
 */
const BUDGET = { timeoutMs: 45_000 }

const PROJECT_ROOT = '/work/project'
const COMPOSER = { kind: 'composer' } as const
const SESSION_START = { cwd: PROJECT_ROOT, surface: 'terminal', isInteractive: true } as const

/** The session model observed on the real machine. */
const SESSION_MODEL = 'claude-opus-5'
/** The ids this environment resolved, read from `modelUsage[].canonicalModel`. */
const HAIKU = 'claude-haiku-5-5'
const SONNET = 'claude-sonnet-5-5'
const OPUS = 'claude-opus-5-5'
/** The fallback the engine actually used when the alias was rejected. */
const FALLBACK = 'claude-opus-4-8'

const ENABLED = {
  promptArchitect: false,
  router: true,
  workspace: false,
  dashboard: true,
  critic: false,
  guardian: false,
  economist: true,
  navigator: false,
  verifier: false,
  timeMachine: false,
}

function settings(router: Record<string, unknown> = {}) {
  return {
    enabled: ENABLED,
    router: {
      mode: 'balanced',
      lightModel: HAIKU,
      balancedModel: SONNET,
      advancedModel: OPUS,
      neverDowngradeBelowSession: false,
      minStepsBetweenSwitches: 2,
      explain: true,
      ...router,
    },
    promptArchitect: { mode: 'off', minLength: 25 },
    economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
  }
}

type Settings = ReturnType<typeof settings>

function submitArgs(text: string) {
  return { text, wait: false, origin: COMPOSER }
}

function commandArgs(command: string, args: string) {
  return { command, args, origin: COMPOSER, presentation: { isFullscreen: false, columns: 100 } }
}

interface Recorded {
  /** Every model the engine was actually asked for, in order. */
  asked: string[]
  logs: string[]
}

function stubs(on: On, s: Settings): Recorded {
  const io: Recorded = { asked: [], logs: [] }

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('store.get', () => ({ value: s }))
  on('store.set', () => ({ value: undefined }))
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.model', () => ({ value: SESSION_MODEL }))
  on('session.root', () => ({ value: PROJECT_ROOT }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('ui.log', (_$, e) => {
    io.logs.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  return io
}

/**
 * A `turn.step` stub that records the model it was asked for and answers on
 * `answersOn` — which is how an engine fallback is simulated faithfully: the
 * usage names a different model from the one requested.
 */
function stepStub(on: On, io: Recorded, answersOn: (asked: string) => string | null) {
  on('turn.step', async function* (_$, e) {
    io.asked.push(e.model)
    const answering = answersOn(e.model)
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage:
        answering === null
          ? null
          : {
              input_tokens: 10,
              output_tokens: 5,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              model: answering,
            },
    }
  })
}

async function drain<T>(stream: AsyncGenerator<unknown, T, undefined>): Promise<T> {
  let step = await stream.next()
  while (step.done !== true) step = await stream.next()
  return step.value
}

/** A simple prompt the router sends to the light tier. */
const SIMPLE = 'Explain what the README says about this project'

async function simpleTurn($: Engine, turnId: string, index = 0) {
  await $.prompt.submit(submitArgs(SIMPLE))
  await $.turn.start({ turnId, text: SIMPLE })
  return drain($.turn.step({ turnId, index, model: SESSION_MODEL, messageCount: 2 }))
}

// --- The alias is never requested ----------------------------------------

test('an alias never reaches the engine, whatever is configured', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ lightModel: 'haiku' }))
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  await simpleTurn($, 'A1')

  // The load-time migration repairs the stored alias, so the engine receives
  // the resolved id. What must never happen is the alias itself being sent:
  // that is what produced [claude-code:unrecognized_model] on the real run.
  expect(io.asked).not.toContain('haiku')
  for (const model of io.asked) {
    expect(model.includes('-')).toBe(true)
    expect(/\d/.test(model)).toBe(true)
  }
})

test('a stored alias is repaired on load rather than used or refused', BUDGET, async ($, on) => {
  // What a store written by the broken version holds.
  const io = stubs(on, settings({ lightModel: 'haiku' }))
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  const status = await $.command.run(commandArgs('nexus', 'status'))

  expect(status.text).toMatch(/was "haiku", which is a model alias/)
  expect(status.text).toMatch(/using claude-haiku-5-5 instead/)
  expect(status.text).toMatch(/\/nexus models/)
})

test('once repaired, the resolved id is what the engine receives', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ lightModel: 'haiku' }))
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  await simpleTurn($, 'A2')

  // The migration replaced the alias with the default id, so the switch happens.
  expect(io.asked).toEqual([HAIKU])
})

// --- Three models, recorded separately -----------------------------------

test('a switch that ran is recorded as applied, with all three models', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  await simpleTurn($, 'B1')

  expect(io.asked).toEqual([HAIKU])
  const panel = await $.command.run(commandArgs('nexus', 'status'))
  expect(panel.text).toMatch(/switches\s+1/)

  const models = await $.command.run(commandArgs('nexus', 'models'))
  expect(models.text).toMatch(/claude-haiku-5-5\s+asked 1x, answered 1x/)
})

test('a fallback is recorded as diverged, not as a saving', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  // The engine answers on its fallback instead of what was asked for — exactly
  // what happened on the real session.
  stepStub(on, io, (asked) => (asked === HAIKU ? FALLBACK : asked))

  await $.session.start(SESSION_START)
  await simpleTurn($, 'B2')

  expect(io.asked).toEqual([HAIKU])
  expect(io.logs.join('\n')).toMatch(/asked for claude-haiku-5-5 but claude-opus-4-8 answered/)
  expect(io.logs.join('\n')).toMatch(/no saving was made/)

  // One divergence is tolerated: it could have been a transient overload. The
  // model is flagged but still in use, and the saving is still denied.
  const models = await $.command.run(commandArgs('nexus', 'models'))
  expect(models.text).toMatch(/claude-haiku-5-5.*diverged 1x/)
  expect(models.text).toMatch(/still in use/)
  expect(models.text).not.toContain('SET ASIDE')
})

test('a step reporting no usage marks the model unavailable', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => (asked === HAIKU ? null : asked))

  await $.session.start(SESSION_START)
  await simpleTurn($, 'B3')

  expect(io.logs.join('\n')).toMatch(/did not run \(no usage reported\)/)
  const models = await $.command.run(commandArgs('nexus', 'models'))
  expect(models.text).toMatch(/reported no usage/)
})

// --- No repeated switch-fail cycle ---------------------------------------

test('after repeated divergence the model is not requested again', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => (asked === HAIKU ? FALLBACK : asked))

  await $.session.start(SESSION_START)
  for (const turnId of ['C1', 'C2', 'C3', 'C4']) await simpleTurn($, turnId)

  // Tolerated once, set aside on the second, never asked again. One divergence
  // is as likely a transient overload as a real fault, so it is forgiven; the
  // cycle still cannot repeat for the rest of the session.
  expect(io.asked.filter((m) => m === HAIKU).length).toBe(2)
  expect(io.asked.length).toBe(4)
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/will stop asking for claude-haiku-5-5/)
})

// --- A routed turn keeps its tier ----------------------------------------

test('a routed turn continues on the same model for its later steps', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(SIMPLE))
  await $.turn.start({ turnId: 'D1', text: SIMPLE })

  // Three requests in one turn, as a real turn with tool calls produces. The
  // engine resolves each from the session model.
  for (const index of [0, 1, 2]) {
    await drain($.turn.step({ turnId: 'D1', index, model: SESSION_MODEL, messageCount: 2 + index }))
  }

  // All three on the cheap model, not just the first. On the real session the
  // third step carried 1892 of the 2016 output tokens.
  expect(io.asked).toEqual([HAIKU, HAIKU, HAIKU])
})

test('an unrouted turn leaves every step on the engine model', BUDGET, async ($, on) => {
  // A hard prompt the router would escalate, but with the session already on
  // the advanced tier there is nothing to do.
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  const hard = 'Design a multi-tenant architecture for the billing service'
  await $.prompt.submit(submitArgs(hard))
  await $.turn.start({ turnId: 'D2', text: hard })
  for (const index of [0, 1]) {
    await drain($.turn.step({ turnId: 'D2', index, model: SESSION_MODEL, messageCount: 2 + index }))
  }

  expect(io.asked).toEqual([SESSION_MODEL, SESSION_MODEL])
})

// --- /nexus models -------------------------------------------------------

test('/nexus models reports the configured tiers and what was observed', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => asked)

  await $.session.start(SESSION_START)
  await simpleTurn($, 'E1')

  const out = await $.command.run(commandArgs('nexus', 'models'))
  expect(out.text).toMatch(/session model\s+claude-opus-5/)
  expect(out.text).toMatch(/light\s+claude-haiku-5-5/)
  expect(out.text).toMatch(/balanced\s+claude-sonnet-5-5/)
  expect(out.text).toMatch(/advanced\s+claude-opus-5-5/)
  // The engine's own model is recorded as seen, which is how a user discovers
  // what this environment actually uses.
  expect(out.text).toMatch(/claude-opus-5\s+seen/)
  expect(out.text).toMatch(/canonicalModel/)
})


// --- Safety-classifier fallbacks are not unavailability -------------------
//
// Added after the ledger set aside healthy models. A classifier re-running a
// request on a documented fallback says nothing about the requested model.

const OPUS_55 = 'claude-opus-5-5'

test('a documented safety fallback does not set the model aside', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ advancedModel: OPUS_55 }))
  // Opus 5.5 -> Opus 5 is the documented biology-flag fallback.
  stepStub(on, io, (asked) => (asked === OPUS_55 ? 'claude-opus-5' : asked))

  await $.session.start(SESSION_START)
  const hard = 'Design a multi-tenant architecture for the billing service'
  await $.prompt.submit(submitArgs(hard))
  await $.turn.start({ turnId: 'S1', text: hard })
  await drain($.turn.step({ turnId: 'S1', index: 0, model: 'claude-sonnet-5-5', messageCount: 2 }))

  expect(io.asked).toEqual([OPUS_55])
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/safety classifier re-ran this request/)
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/so it stays in use/)

  const models = await $.command.run(commandArgs('nexus', 'models'))
  expect(models.text).toMatch(/safety fallback 1x/)
  expect(models.text).not.toContain('SET ASIDE')
  expect(models.text).toMatch(/judgement about the request content, not the model/)
})

test('a model after a safety fallback is still requested on the next turn', BUDGET, async ($, on) => {
  const io = stubs(on, settings({ advancedModel: OPUS_55 }))
  stepStub(on, io, (asked) => (asked === OPUS_55 ? 'claude-opus-5' : asked))

  await $.session.start(SESSION_START)
  const hard = 'Design a multi-tenant architecture for the billing service'
  for (const turnId of ['S2', 'S3']) {
    await $.prompt.submit(submitArgs(hard))
    await $.turn.start({ turnId, text: hard })
    await drain($.turn.step({ turnId, index: 0, model: 'claude-sonnet-5-5', messageCount: 2 }))
  }

  // Asked both times: a content judgement must not retire a working model.
  expect(io.asked).toEqual([OPUS_55, OPUS_55])
})

test('one undocumented divergence is tolerated, the second sets it aside', BUDGET, async ($, on) => {
  const io = stubs(on, settings())
  stepStub(on, io, (asked) => (asked === HAIKU ? FALLBACK : asked))

  await $.session.start(SESSION_START)
  await simpleTurn($, 'S4')
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/in case that was transient/)

  await simpleTurn($, 'S5')
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/will stop asking for claude-haiku-5-5/)

  // Asked twice, then never again.
  await simpleTurn($, 'S6')
  expect(io.asked.filter((m) => m === HAIKU).length).toBe(2)
})
