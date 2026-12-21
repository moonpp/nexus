/**
 * The Prompt Architect's review and confirmation interface, through the engine.
 *
 * ===========================================================================
 * These run under `claude plugin test`, so `prompt.submit` arrives through
 * Claude Code's real middleware chain and `$.ui.ask` really is raised as an
 * `AskUserQuestion` tool call. What they establish that the pure-core suite
 * cannot:
 *
 *   - `review` mode writes the before/after lines through `$.ui.log` and
 *     submits the revision
 *   - `confirm` mode raises a question, and the answer decides what is
 *     submitted
 *   - when nobody can answer, the prompt is submitted **exactly as typed** —
 *     the fail-safe that matters, because a `claude -p` run has no UI
 *   - `/nexus status` separates a correction the Architect *proposed* from one
 *     that was actually *applied*
 *
 * No model is called. These verify the interface and the bookkeeping, not that
 * a model understood anything.
 * ===========================================================================
 */
import { expect, test } from 'claude-code/testing'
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

/** A prompt with enough misspellings that the Architect has work to do. */
const TYPO_PROMPT = 'pelase chekc teh funtion adn tell me whats wrong with the lenght calculation'

function settings(mode: 'auto' | 'review' | 'confirm' | 'off') {
  return {
    enabled: {
      promptArchitect: true,
      router: false,
      workspace: true,
      dashboard: true,
      critic: false,
      guardian: false,
      economist: false,
      navigator: false,
      verifier: false,
      timeMachine: false,
    },
    router: { mode: 'balanced', neverDowngradeBelowSession: false, explain: false },
    promptArchitect: { mode, minLength: 25 },
    economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
  }
}

type Settings = ReturnType<typeof settings>

const SESSION_START = { cwd: PROJECT_ROOT, surface: 'terminal', isInteractive: true } as const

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

interface Recorded {
  logs: string[]
  /** Every question the mod raised through `$.ui.ask`. */
  asked: string[]
}

/**
 * Stub Claude Code at the end of every chain NEXUS touches.
 *
 * `answer` decides what the confirmation question resolves to: a string is
 * returned as the chosen option, and `null` makes the tool call fail, which is
 * how a run with no UI behaves.
 */
function stubs(on: On, s: Settings, answer: string | null): Recorded {
  const io: Recorded = { logs: [], asked: [] }

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('store.get', () => ({ value: s }))
  on('store.set', () => ({ value: undefined }))
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.model', () => ({ value: 'claude-sonnet-5' }))
  on('session.root', () => ({ value: PROJECT_ROOT }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 12_000, window: 200_000, percent: 6 },
      rateLimits: [{ kind: 'five_hour' as const, percentUsed: 10 }],
    },
  }))
  on('ui.log', (_$, e) => {
    io.logs.push(e.text)
    return { value: undefined }
  })
  on('tool.call', (_$, e) => {
    // `$.ui.ask` reaches the mod as a call to the AskUserQuestion tool.
    // AskUserQuestion is not a member of the built-in tool union, so the
    // comparison is made on a widened copy.
    if ((e.tool as string) !== 'AskUserQuestion') return { result: 'ok' }
    const questions = (e as unknown as { questions: { question: string }[] }).questions
    const question = questions[0]!.question
    io.asked.push(question)
    if (answer === null) throw new Error('no UI is attached to this run')
    return { result: { answers: { [question]: answer } } }
  })

  return io
}

// --- review mode ----------------------------------------------------------

test('review mode submits the revision and shows what changed', BUDGET, async ($, on) => {
  const io = stubs(on, settings('review'), 'Send corrected')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  // The revision is what goes through.
  expect(answer.text).toMatch(/Please check the function and/)
  expect(answer.text).toMatch(/length calculation/)

  // And the user is told, with both versions, so a wrong correction is visible.
  const shown = io.logs.join(String.fromCharCode(10))
  expect(shown).toMatch(/prompt corrected/)
  expect(shown).toMatch(/before: pelase chekc teh funtion/)
  expect(shown).toMatch(/after:  Please check the function/)

  // Review mode reports; it does not ask.
  expect(io.asked.length).toBe(0)
})

test('review mode says nothing when there is nothing to correct', BUDGET, async ($, on) => {
  const io = stubs(on, settings('review'), 'Send corrected')
  const clean = 'Please check the function and tell me what is wrong with the length calculation.'

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(clean))

  expect(answer.text).toBe(clean)
  expect(io.logs.join(String.fromCharCode(10))).not.toMatch(/prompt corrected/)
})

// --- confirm mode ---------------------------------------------------------

test('confirm mode asks before rewriting, and applies an accepted revision', BUDGET, async ($, on) => {
  const io = stubs(on, settings('confirm'), 'Send corrected')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  expect(io.asked.length).toBe(1)
  // The question carries both versions, so the choice is an informed one.
  expect(io.asked[0]).toMatch(/NEXUS rewrote your prompt/)
  expect(io.asked[0]).toMatch(/before: pelase chekc teh funtion/)
  expect(io.asked[0]).toMatch(/after:  Please check the function/)

  expect(answer.text).toMatch(/Please check the function and/)
})

test('declining in confirm mode submits the prompt exactly as typed', BUDGET, async ($, on) => {
  const io = stubs(on, settings('confirm'), 'Send original')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  expect(io.asked.length).toBe(1)
  expect(answer.text).toBe(TYPO_PROMPT)
})

test('an unrecognised answer is treated as a decline, not as consent', BUDGET, async ($, on) => {
  // A build that returns something unexpected must not be read as approval.
  stubs(on, settings('confirm'), 'Something else entirely')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  expect(answer.text).toBe(TYPO_PROMPT)
})

test('when nobody can be asked, the prompt goes through unchanged', BUDGET, async ($, on) => {
  // This is the `claude -p` case: there is no UI, so $.ui.ask fails. A rewrite
  // the user never saw must not be applied on their behalf.
  const io = stubs(on, settings('confirm'), null)

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  expect(io.asked.length).toBe(1)
  expect(answer.text).toBe(TYPO_PROMPT)
})

test('a failed confirmation does not take the turn down with it', BUDGET, async ($, on) => {
  // The prompt must still reach Claude Code. A module failing closed would
  // otherwise block the session.
  stubs(on, settings('confirm'), null)

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))

  // The declarations allow an absent `text`, so assert on the value itself:
  // the prompt reached Claude Code, carrying what the user typed.
  expect(answer.text).toBe(TYPO_PROMPT)
})

// --- what status then claims ---------------------------------------------

test('status separates a proposed correction from an applied one', BUDGET, async ($, on) => {
  stubs(on, settings('confirm'), 'Send original')

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(TYPO_PROMPT))
  const status = await $.command.run(commandArgs('status'))

  // The Architect found corrections, and none of them were submitted. Saying
  // "corrected 1" here would claim a change that never reached the model.
  expect(status.text).toMatch(/found\s+1/)
  expect(status.text).toMatch(/applied\s+0/)
  expect(status.text).toMatch(/not applied\s+1/)
  expect(status.text).toMatch(/you chose to send the original/)
})

test('status records that there was nobody to confirm with', BUDGET, async ($, on) => {
  stubs(on, settings('confirm'), null)

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(TYPO_PROMPT))
  const status = await $.command.run(commandArgs('status'))

  expect(status.text).toMatch(/applied\s+0/)
  expect(status.text).toMatch(/no one was available to confirm/)
})

test('status counts an accepted correction as applied', BUDGET, async ($, on) => {
  stubs(on, settings('confirm'), 'Send corrected')

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs(TYPO_PROMPT))
  const status = await $.command.run(commandArgs('status'))

  expect(status.text).toMatch(/found\s+1/)
  expect(status.text).toMatch(/applied\s+1/)
  expect(status.text).not.toMatch(/not applied/)
})

test('auto mode applies without asking, and says so in status', BUDGET, async ($, on) => {
  const io = stubs(on, settings('auto'), 'Send corrected')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))
  const status = await $.command.run(commandArgs('status'))

  expect(io.asked.length).toBe(0)
  expect(answer.text).toMatch(/Please check the function and/)
  expect(status.text).toMatch(/applied\s+1/)
})

test('off mode neither corrects nor claims a correction', BUDGET, async ($, on) => {
  const io = stubs(on, settings('off'), 'Send corrected')

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(TYPO_PROMPT))
  const status = await $.command.run(commandArgs('status'))

  expect(answer.text).toBe(TYPO_PROMPT)
  expect(io.asked.length).toBe(0)
  expect(status.text).toMatch(/found\s+0/)
  expect(status.text).toMatch(/applied\s+0/)
  // The prompt was still seen, so the count of prompts is honest either way.
  expect(status.text).toMatch(/seen\s+1/)
})

// --- structural hints are advice, never edits -----------------------------

test('a structural hint is surfaced but never applied to the text', BUDGET, async ($, on) => {
  const io = stubs(on, settings('review'), 'Send corrected')
  // Several unrelated requests in one prompt: something to point out, but not
  // something NEXUS may rewrite on the user's behalf.
  const many =
    'add caching to the resolver and rename the config file and ' +
    'write the migration notes and update the changelog and ' +
    'fix the retry loop and document the new flag'

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs(many))

  const shown = io.logs.join(String.fromCharCode(10))
  expect(shown).toMatch(/^prompt: /m)
  expect(shown).toMatch(/separate actions requested in prose/)
  // The wording of the hint may change; what matters is that the request
  // itself was not restructured. Every action the user asked for survives.
  for (const action of ['caching', 'rename the config file', 'migration notes', 'document the new flag']) {
    expect(answer.text).toContain(action)
  }
})
