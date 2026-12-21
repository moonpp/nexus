/**
 * What Guardian *claims* it did, versus what it did.
 *
 * ===========================================================================
 * Added after a live run exposed a reporting gap rather than a safety gap.
 * Guardian tightened a `git clean -fd` to `ask`, Claude Code blocked the call,
 * nothing was deleted — and `/nexus status` reported:
 *
 *     calls flagged   1
 *     refused         0
 *
 * Both numbers were true of the `tool.call` deny path, and together they read
 * as though Guardian had watched the call go by. A guard that under-reports
 * its own interventions is as misleading as one that over-reports them, so the
 * two paths are now counted separately.
 *
 * These run under `claude plugin test`: the permission chain is Claude Code's
 * real one, and the stub stands in for its final decision. No command runs.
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

/** A dry run. It matches `git-clean-force` (warn) and deletes nothing. */
const DRY_RUN_CLEAN = 'git clean -nfd'

/** Matches the same warn-level rule, without the dry-run flag. */
const REAL_CLEAN = 'git clean -fd'

function settings(destructiveCommands: 'warn' | 'ask' | 'deny' = 'ask') {
  return {
    enabled: {
      promptArchitect: false,
      router: false,
      workspace: true,
      dashboard: true,
      critic: false,
      guardian: true,
      economist: false,
      navigator: false,
      verifier: false,
      timeMachine: false,
    },
    router: { mode: 'balanced', neverDowngradeBelowSession: false, explain: false },
    promptArchitect: { mode: 'off', minLength: 25 },
    economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
    guardian: { destructiveCommands, redactSecrets: true },
  }
}

const SESSION_START = { cwd: PROJECT_ROOT, surface: 'terminal', isInteractive: true } as const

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
}

/**
 * Stub the engine. `engineDecision` is what Claude Code's own permission
 * system had already decided before Guardian saw the call — Guardian may only
 * tighten it.
 */
function stubs(on: On, s: ReturnType<typeof settings>, engineDecision = 'allow'): Recorded {
  const io: Recorded = { logs: [] }

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('store.get', () => ({ value: s }))
  on('store.set', () => ({ value: undefined }))
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.model', () => ({ value: 'claude-sonnet-5' }))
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
  on('tool.call', () => ({ result: 'ok' }))
  on('tool.check', () => ({ decision: engineDecision as 'allow' }))

  return io
}

/**
 * A `tool.call` input. The tool's arguments are fields of the event itself.
 */
function bashCall(command: string) {
  return { tool: 'Bash' as const, command, tool_use_id: `toolu_${command.length}` }
}

/**
 * A `tool.check` input. Its arguments arrive under `input`, not as fields —
 * the two events genuinely differ in shape, which is why Guardian reads them
 * differently.
 */
function bashCheck(command: string) {
  return { tool: 'Bash' as const, input: { command }, tool_use_id: `toolu_${command.length}` }
}

// --- the escalation path --------------------------------------------------

test('a warning tightens the engine decision to ask', BUDGET, async ($, on) => {
  const io = stubs(on, settings())

  await $.session.start(SESSION_START)
  const decision = await $.tool.check(bashCheck(DRY_RUN_CLEAN))

  expect(decision.decision).toBe('ask')
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/guardian: allow → ask/)
})

test('an escalated call is counted as sent to the prompt, not as passed', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  // The call event is what pushes the finding record; the check is what
  // settles its outcome. A real run raises both, in this order.
  await $.tool.call(bashCall(DRY_RUN_CLEAN))
  await $.tool.check(bashCheck(DRY_RUN_CLEAN))
  const status = await $.command.run(commandArgs('status'))

  expect(status.text).toMatch(/calls flagged\s+1/)
  expect(status.text).toMatch(/sent to prompt\s+1/)
  // It did not run on its own, and status must not imply it did.
  expect(status.text).toMatch(/does not run unless it is approved/)
})

test('status does not claim a refusal that did not happen', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.tool.call(bashCall(REAL_CLEAN))
  await $.tool.check(bashCheck(REAL_CLEAN))
  const status = await $.command.run(commandArgs('status'))

  // `tool.call` refuses only a critical finding. This one is a warning, so the
  // honest count is zero refusals and one escalation.
  expect(status.text).toMatch(/refused\s+0/)
  expect(status.text).toMatch(/sent to prompt\s+1/)
})

test('a call Guardian never flagged is counted nowhere', BUDGET, async ($, on) => {
  stubs(on, settings())

  await $.session.start(SESSION_START)
  await $.tool.call(bashCall('git status --porcelain'))
  await $.tool.check(bashCheck('git status --porcelain'))
  const status = await $.command.run(commandArgs('status'))

  expect(status.text).toMatch(/calls flagged\s+0/)
  expect(status.text).toMatch(/sent to prompt\s+0/)
  expect(status.text).not.toMatch(/does not run unless it is approved/)
})

test('Guardian never loosens a decision the engine had already tightened', BUDGET, async ($, on) => {
  // The engine said deny. A warning must not turn that into ask.
  stubs(on, settings(), 'deny')

  await $.session.start(SESSION_START)
  const decision = await $.tool.check(bashCheck(DRY_RUN_CLEAN))

  expect(decision.decision).toBe('deny')
})

test('warn-only configuration reports but does not escalate', BUDGET, async ($, on) => {
  const io = stubs(on, settings('warn'))

  await $.session.start(SESSION_START)
  await $.tool.call(bashCall(DRY_RUN_CLEAN))
  const decision = await $.tool.check(bashCheck(DRY_RUN_CLEAN))
  const status = await $.command.run(commandArgs('status'))

  expect(decision.decision).toBe('allow')
  // Still flagged and still reported, so the user is not left uninformed.
  expect(io.logs.join(String.fromCharCode(10))).toMatch(/git-clean-force/)
  expect(status.text).toMatch(/calls flagged\s+1/)
  expect(status.text).toMatch(/sent to prompt\s+0/)
})
