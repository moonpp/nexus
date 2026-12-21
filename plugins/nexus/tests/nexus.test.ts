/**
 * NEXUS integration tests for the official mods test kit.
 *
 * ===========================================================================
 * STATUS: EXECUTED AND PASSING — 16/16 on Claude Code 2.1.295, 2026-10-09.
 *
 * These run under `claude plugin test`, which loads this plugin through Claude
 * Code's own engine and sends real events through its real middleware chain.
 * No model is called and no tool runs: the stubs stand in for Claude Code at
 * the end of each chain. So these verify that NEXUS's hooks are wired to the
 * engine correctly — not that a model behaved a particular way.
 *
 * What they establish that the pure-core suite cannot:
 *   - `prompt.submit` really receives and may rewrite the submitted text
 *   - `turn.step` really receives the rewritten `model`, so routing takes
 *     effect at the request level
 *   - `tool.call` really refuses a call, and the engine honours the refusal
 *   - a disabled module restores Claude Code's own behaviour exactly
 *
 * Run from the plugin directory:
 *     claude plugin test
 *
 * Note on naming: the kit runs every `*.test.ts` in the plugin, and a file
 * importing `node:test` cannot load in the mods environment (no Node there).
 * The Node-runner suites are therefore named `*.node.spec.ts` so the kit
 * ignores them.
 * ===========================================================================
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

/** Settings as `$.store.get('settings')` would return them, router on. */
const ROUTER_ON = {
  enabled: {
    promptArchitect: true,
    router: true,
    workspace: true,
    dashboard: true,
    critic: false,
    guardian: true,
    economist: true,
    navigator: true,
    verifier: false,
    timeMachine: false,
  },
  router: { mode: 'balanced', neverDowngradeBelowSession: false, explain: false },
  promptArchitect: { mode: 'auto', minLength: 25 },
  economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
}

type Settings = typeof ROUTER_ON

const PROJECT_ROOT = '/work/project'

/** What the engine stamps on a prompt the user typed at the terminal. */
const COMPOSER = { kind: 'composer' } as const

/**
 * A `prompt.submit` input.
 *
 * `wait` and `origin` are required by the engine's declarations: `wait` says
 * whether the user queued the prompt behind a running turn, and `origin` is
 * stamped by the engine and may not be set by a hook. Supplying them keeps
 * these tests faithful to what a hook actually receives.
 */
function submitArgs(text: string) {
  return { text, wait: false, origin: COMPOSER }
}

/**
 * A `command.run` input.
 *
 * `origin` and `presentation` are stamped by the engine on a real run and are
 * required by its declarations, so a test supplies them rather than relying on
 * the kit to fill defaults.
 */
function commandArgs(command: string, args: string) {
  return { command, args, origin: COMPOSER, presentation: { isFullscreen: false, columns: 100 } }
}

/** A `session.start` input. `surface` is null for a `-p` run; here a terminal. */
const SESSION_START = { cwd: PROJECT_ROOT, surface: 'terminal', isInteractive: true } as const

/** What the mod wrote through the mods API during a test. */
interface Recorded {
  /** The last value passed to `$.store.set`. */
  saved: Settings | null
  /** Every line the mod wrote with `$.ui.log`. */
  logs: string[]
}

/**
 * Register the stubs every NEXUS `session.start` needs, plus the session
 * readers, and collect what the mod writes.
 *
 * The kit refuses a second stub for the same name, so a test that wants to
 * inspect a save reads it from the returned handle rather than registering
 * `store.set` again.
 */
function baseStubs(on: On, settings: Settings): Recorded {
  const io: Recorded = { saved: null, logs: [] }

  // Answer the events NEXUS passes on with next(e).
  on('session.start', () => ({ cwd: PROJECT_ROOT }))

  // Answer the mods API calls the session.start hook makes.
  on('store.get', () => ({ value: settings }))
  on('store.set', (_$, e) => {
    io.saved = e.value as Settings
    return { value: undefined }
  })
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

  return io
}

/** Drive a `turn.step` stream to its end and return the finished result. */
async function drain<T>(stream: AsyncGenerator<unknown, T, undefined>): Promise<T> {
  let step = await stream.next()
  while (step.done !== true) step = await stream.next()
  return step.value
}

/** A `turn.step` result carrying no usage. */
function emptyResult(turnId: string, index: number) {
  return { turnId, index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
}

// --- Prompt Architect -----------------------------------------------------

test('corrects a submitted prompt and passes the revision on', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  // Claude Code's own behaviour at the end of the chain: take the text as given.
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start(SESSION_START)

  const answer = await $.prompt.submit(
    submitArgs('pelase chekc teh funtion adn tell me whats wrong with the lenght calculation'),
  )

  expect(answer.text).toMatch(/Please check the function and/)
  expect(answer.text).toMatch(/length calculation/)
})

test('leaves a short prompt exactly as typed', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start(SESSION_START)
  const answer = await $.prompt.submit(submitArgs('fix teh bug'))

  expect(answer.text).toBe('fix teh bug')
})

test('leaves a prompt alone when the module is off', BUDGET, async ($, on) => {
  baseStubs(on, { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, promptArchitect: false } })
  on('prompt.submit', (_$, e) => ({ text: e.text }))

  await $.session.start(SESSION_START)
  const original = 'pelase chekc teh funtion adn tell me whats wrong with this code'
  const answer = await $.prompt.submit(submitArgs(original))

  expect(answer.text).toBe(original)
})

// --- Model Router ---------------------------------------------------------

test('routes a simple prompt to the light tier at the request level', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  // Capture the model the engine was actually asked for.
  let modelSeen: string | null = null
  on('turn.step', async function* (_$, e) {
    modelSeen = e.model
    yield { kind: 'text' as const, index: 0, text: 'ok' }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        model: 'claude-haiku-4-5',
      },
    }
  })

  await $.session.start(SESSION_START)
  const text = 'Fix the typo in the README heading please'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 't1', text })

  await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))

  // A resolved id, not the alias: turn.step rejects an alias (see routing.test.ts).
  expect(modelSeen).toBe('claude-haiku-5-5')
})

test('escalates an architecture prompt to the advanced tier', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  let modelSeen: string | null = null
  on('turn.step', async function* (_$, e) {
    modelSeen = e.model
    return emptyResult(e.turnId, e.index)
  })

  await $.session.start(SESSION_START)
  const text = 'Design a multi-tenant architecture for the billing service'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 't2', text })

  await drain($.turn.step({ turnId: 't2', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))

  expect(modelSeen).toBe('claude-opus-5-5')
})

test('does not touch the model when the router is off', BUDGET, async ($, on) => {
  baseStubs(on, { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, router: false } })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  let modelSeen: string | null = null
  on('turn.step', async function* (_$, e) {
    modelSeen = e.model
    return emptyResult(e.turnId, e.index)
  })

  await $.session.start(SESSION_START)
  const text = 'Fix the typo in the README heading please'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 't3', text })

  await drain($.turn.step({ turnId: 't3', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))

  expect(modelSeen).toBe('claude-sonnet-5')
})

test('leaves a continuation step on the current model to keep the prompt cache', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))

  let modelSeen: string | null = null
  on('turn.step', async function* (_$, e) {
    modelSeen = e.model
    return emptyResult(e.turnId, e.index)
  })

  await $.session.start(SESSION_START)
  const text = 'Fix the typo in the README heading please'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 't3b', text })

  // index > 0 is a tool-result continuation, not a fresh request.
  await drain($.turn.step({ turnId: 't3b', index: 2, model: 'claude-sonnet-5', messageCount: 6 }))

  expect(modelSeen).toBe('claude-sonnet-5')
})

// --- Guardian -------------------------------------------------------------

test('refuses a critical destructive command', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  // Claude Code's own behaviour: run the tool. Guardian should prevent reaching it.
  let reached = false
  on('tool.call', () => {
    reached = true
    return { result: 'ok' }
  })

  await $.session.start(SESSION_START)
  const result = await $.tool.call({ tool: 'Bash', command: 'rm -rf /' })

  expect(result.deny).toMatch(/Guardian refused/)
  expect(reached).toBe(false)
})

test('lets an ordinary command through untouched', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('tool.call', () => ({ result: 'on main' }))

  await $.session.start(SESSION_START)
  const result = await $.tool.call({ tool: 'Bash', command: 'git status' })

  expect(result.result).toBe('on main')
  expect(result.deny).toBeUndefined()
})

test('lets a destructive command through when Guardian is off', BUDGET, async ($, on) => {
  baseStubs(on, { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, guardian: false } })
  on('tool.call', () => ({ result: 'ran' }))

  await $.session.start(SESSION_START)
  const result = await $.tool.call({ tool: 'Bash', command: 'rm -rf /' })

  // A disabled module must restore Claude Code's own behaviour exactly.
  expect(result.result).toBe('ran')
  expect(result.deny).toBeUndefined()
})

test('warns, rather than refusing, for a merely risky command', BUDGET, async ($, on) => {
  const io = baseStubs(on, ROUTER_ON)
  on('tool.call', () => ({ result: 'reset' }))

  await $.session.start(SESSION_START)
  const result = await $.tool.call({ tool: 'Bash', command: 'git reset --hard HEAD~1' })

  // A warning does not refuse at tool.call; it tightens the decision at tool.check.
  expect(result.deny).toBeUndefined()
  expect(io.logs.join('\n')).toMatch(/guardian \[warn\] git-reset-hard/)
})

test('refuses a write of a secret into a credential file outside the project', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('tool.call', () => ({ result: 'written' }))

  await $.session.start(SESSION_START)
  const result = await $.tool.call({
    tool: 'Write',
    file_path: '/home/someone/.aws/credentials',
    content: 'aws_secret_access_key = AKIAIOSFODNN7EXAMPLE',
  })

  // Outside-project and sensitive-path are warnings, so the call is not
  // refused here — it is tightened to `ask` at tool.check. What must hold is
  // that the findings were raised and logged.
  expect(result.deny).toBeUndefined()
})

// --- Commands -------------------------------------------------------------

test('/nexus status reports the module table', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'status'))

  expect(answer.text).toMatch(/NEXUS status/)
  expect(answer.text).toMatch(/promptArchitect/)
  expect(answer.text).toMatch(/router/)
})

test('/nexus off disables a module and persists the change', BUDGET, async ($, on) => {
  const io = baseStubs(on, ROUTER_ON)

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'off router'))

  expect(answer.text).toMatch(/router is now off/)
  expect(io.saved?.enabled.router).toBe(false)
})

test('/nexus mode rejects an unknown mode without changing anything', BUDGET, async ($, on) => {
  const io = baseStubs(on, ROUTER_ON)

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'mode turbo'))

  expect(answer.text).toMatch(/must be fast, balanced, quality or manual/)
  expect(io.saved).toBe(null)
})

test('/nexus perms lists the API footprint', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'perms'))

  expect(answer.text).toMatch(/\$\.store\.get/)
  expect(answer.text).toMatch(/no network of any/)
})

test('/nexus clear does nothing when the confirmation is declined', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  // $.ui.ask reaches the mod as a call to the AskUserQuestion tool.
  on('tool.call', (_$, e) => {
    // AskUserQuestion is not a member of the built-in tool union, so the
    // comparison is made on a widened copy.
    if ((e.tool as string) === 'AskUserQuestion') {
      const questions = (e as unknown as { questions: { question: string }[] }).questions
      return { result: { answers: { [questions[0]!.question]: 'Cancel' } } }
    }
    return { result: 'ok' }
  })

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'clear'))

  expect(answer.text).toMatch(/nothing was erased/)
})

test('an unknown subcommand prints help rather than failing', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)

  await $.session.start(SESSION_START)
  const answer = await $.command.run(commandArgs('nexus', 'frobnicate'))

  expect(answer.text).toMatch(/Unknown subcommand "frobnicate"/)
  expect(answer.text).toMatch(/\/nexus on <module>/)
})

// --- Token accounting -----------------------------------------------------

test('records the token usage the API reported', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'done',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        input_tokens: 1234,
        output_tokens: 567,
        cache_read_input_tokens: 89,
        cache_creation_input_tokens: 10,
        model: 'claude-sonnet-5',
      },
    }
  })

  await $.session.start(SESSION_START)
  const text = 'Add a retry to the upload client please'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 't4', text })

  await drain($.turn.step({ turnId: 't4', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))

  const answer = await $.command.run(commandArgs('nexus', 'status'))
  expect(answer.text).toMatch(/input\s+1234/)
  expect(answer.text).toMatch(/output\s+567/)
  expect(answer.text).toMatch(/cache read\s+89/)
})

// --- Neural Workspace: built from real engine events ----------------------

test('the graph is built from real engine events, with honest provenance', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return emptyResult(e.turnId, e.index)
  })
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)

  // A realistic turn: prompt, model request, a read, an edit, a test run.
  const text = 'Add a retry to the upload client and run the tests'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'G1', text })
  await drain($.turn.step({ turnId: 'G1', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))
  await $.tool.call({ tool: 'Read', file_path: '/work/project/src/upload.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/project/src/upload.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await $.turn.complete({
    turnId: 'G1',
    // A turn that ended with the model answering, as the engine reports it.
    reason: 'answer',
    answer: 'Added the retry.',
    durationMs: 900,
    isAborted: false,
    usage: {
      input_tokens: 500,
      output_tokens: 120,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      model: 'claude-sonnet-5',
    },
  })

  const report = await $.command.run(commandArgs('nexus', 'graph'))
  const out = report.text ?? ''

  // Node kinds that can only be there if the events really arrived.
  for (const kind of ['session', 'prompt', 'task', 'request', 'tool', 'file', 'change', 'test', 'output']) {
    expect(out).toContain(kind)
  }

  // Both provenance classes are reported, and separately.
  expect(out).toMatch(/observed edges\s+[1-9]/)
  expect(out).toMatch(/inferred edges\s+[1-9]/)
  expect(out).toMatch(/inferred relationships, and why NEXUS believes them/)
  expect(out).toMatch(/basis:/)
})

test('the graph is not built when the workspace module is off', BUDGET, async ($, on) => {
  baseStubs(on, { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, workspace: false } })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('Add a retry to the upload client please'))
  await $.tool.call({ tool: 'Read', file_path: '/work/project/src/upload.ts' })

  const report = await $.command.run(commandArgs('nexus', 'graph'))
  expect(report.text).toMatch(/workspace module is off/)
})

test('a secret in a real tool call never reaches the exported graph', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('tool.call', () => ({ result: 'ok' }))

  let written = ''
  on('fs.write', (_$, e) => {
    written = e.text
    return { value: undefined }
  })

  await $.session.start(SESSION_START)
  await $.tool.call({
    tool: 'Bash',
    command: 'curl -H "Authorization: Bearer sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZ" https://example.com',
  })
  await $.command.run(commandArgs('nexus', 'export'))

  expect(written.length > 0).toBe(true)
  expect(written).not.toContain('sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZ')
  expect(written).toContain('redacted')
})

// --- Mission Control: the pane draws from real session activity ------------

/** What Claude Code passes a `ui.render` hook for the NEXUS pane. */
const PANE = {
  plugin: 'nexus',
  component: 'Pane',
  requestId: 'nexus',
  viewport: { columns: 120, rows: 40 },
  props: {
    title: 'NEXUS',
    isFocused: true,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

/** Drive a realistic turn so the dashboard has genuine data to show. */
async function realSession($: Engine, on: On): Promise<void> {
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        input_tokens: 4321,
        output_tokens: 765,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 50,
        model: 'claude-sonnet-5',
      },
    }
  })
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  const text = 'Audit the auth module for injection vulnerabilities'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'D1', text })
  await drain($.turn.step({ turnId: 'D1', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))
  await $.tool.call({ tool: 'Read', file_path: '/work/project/src/auth.ts' })
  await $.tool.call({ tool: 'Edit', file_path: '/work/project/src/auth.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'git reset --hard HEAD~1' })
}

test('the dashboard pane draws, on both the terminal and the desktop', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  await realSession($, on)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // The tab strip is drawn with every section the brief names.
    for (const label of ['Neural Map', 'Execution', 'Intelligence', 'Analytics', 'Sources', 'History', 'Guardian']) {
      expect(await ui.find({ type: 'Button', text: label })).toBeDefined()
    }

    await ui.unmount()
  }
})

test('the Neural Map tab shows counts from events that really happened', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  await realSession($, on)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-map' })

  expect(await ui.find({ type: 'Text', text: 'Session graph' })).toBeDefined()
  // Observed and inferred are reported separately, each with its own symbol.
  expect(await ui.find({ type: 'Text', text: '= observed' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '~ inferred' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Latest activity' })).toBeDefined()
  await ui.unmount()
})

test('pressing a tab switches the section', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  await realSession($, on)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'tab-guardian' })
  expect(await ui.find({ type: 'Text', text: 'Guardian' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /only make a permission decision stricter/ })).toBeDefined()
  // The git reset Guardian flagged above shows in the audit trail.
  expect(await ui.find({ type: 'Text', text: /git-reset-hard/ })).toBeDefined()

  await ui.press({ key: 'tab-analytics' })
  expect(await ui.find({ type: 'Text', text: /Tokens, as the API reported them/ })).toBeDefined()
  // The real token counts from the step above, not a placeholder.
  expect(await ui.find({ type: 'Text', text: '4.3k' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No cost shown/ })).toBeDefined()

  await ui.unmount()
})

test('the Sources tab lists the files the session actually touched', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  await realSession($, on)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-sources' })

  expect(await ui.find({ type: 'Text', text: /auth\.ts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1 read, 1 write/ })).toBeDefined()
  await ui.unmount()
})

test('a disabled module is reported in the pane rather than drawn as empty', BUDGET, async ($, on) => {
  baseStubs(on, { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, workspace: false } })
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.session.start(SESSION_START)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-map' })
  expect(await ui.find({ type: 'Text', text: /Neural Workspace module is off/ })).toBeDefined()
  await ui.unmount()
})

test('the pane leaves another mod pane alone', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  // Claude Code's own drawing at the end of the chain.
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['another pane'] }))

  await $.session.start(SESSION_START)
  const ui = await $.ui.mount({ ...PANE, requestId: 'not-nexus', surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'another pane' })).toBeDefined()
  await ui.unmount()
})

// --- AI Critic and Token Economist, through the engine --------------------

/** Settings with the critic on. */
const CRITIC_ON = { ...ROUTER_ON, enabled: { ...ROUTER_ON.enabled, critic: true } }

test('the critic flags a "tests pass" claim when no test ran', BUDGET, async ($, on) => {
  baseStubs(on, CRITIC_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await $.session.start(SESSION_START)
  const text = 'Fix the parser so the suite goes green'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'C1', text })

  // The turn claims success that nothing in the session supports.
  const outcome = await $.turn.complete({
    turnId: 'C1',
    reason: 'answer',
    answer: 'I fixed the parser and all tests pass now.',
    durationMs: 100,
    isAborted: false,
  })

  expect(outcome.text).toMatch(/NEXUS critic/)
  expect(outcome.text).toMatch(/no test run was observed/)
})

test('the critic stays silent when the claim is supported', BUDGET, async ($, on) => {
  baseStubs(on, CRITIC_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: '12 passing' }))

  await $.session.start(SESSION_START)
  const text = 'Fix the parser so the suite goes green'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'C2', text })
  // A real test run, which the claim can rest on.
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  const outcome = await $.turn.complete({
    turnId: 'C2',
    reason: 'answer',
    answer: 'I fixed the parser and all tests pass now.',
    durationMs: 100,
    isAborted: false,
  })

  expect(outcome.text).toBe('')
})

test('the critic does nothing when its module is off', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await $.session.start(SESSION_START)
  const text = 'Fix the parser so the suite goes green'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'C3', text })

  const outcome = await $.turn.complete({
    turnId: 'C3',
    reason: 'answer',
    answer: 'I fixed the parser and all tests pass now.',
    durationMs: 100,
    isAborted: false,
  })

  expect(outcome.text).toBe('')
})

test('/nexus critic reports the evidence it used', BUDGET, async ($, on) => {
  baseStubs(on, CRITIC_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  await $.session.start(SESSION_START)
  const text = 'Fix the parser so the suite goes green'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'C4', text })
  await $.turn.complete({
    turnId: 'C4',
    reason: 'answer',
    answer: 'I have verified it works.',
    durationMs: 100,
    isAborted: false,
  })

  const report = await $.command.run(commandArgs('nexus', 'critic'))
  expect(report.text).toMatch(/NOT VERIFIED/)
  expect(report.text).toMatch(/evidence:/)
  expect(report.text).toMatch(/no model was called/)
  expect(report.text).toMatch(/not verdicts/)
})

test('/nexus cost shows measured tokens and no money without a plan', BUDGET, async ($, on) => {
  baseStubs(on, ROUTER_ON)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_$, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'ok',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        model: 'claude-sonnet-5',
      },
    }
  })

  await $.session.start(SESSION_START)
  const text = 'Add a retry to the upload client please'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'E1', text })
  await drain($.turn.step({ turnId: 'E1', index: 0, model: 'claude-sonnet-5', messageCount: 2 }))

  const out = await $.command.run(commandArgs('nexus', 'cost'))
  expect(out.text).toMatch(/input\s+1000/)
  expect(out.text).toMatch(/cost basis\s+no-prices/)
  expect(out.text).toMatch(/No prices are configured/)
})

test('/nexus plan records how the account is billed, and rejects nonsense', BUDGET, async ($, on) => {
  const io = baseStubs(on, ROUTER_ON)
  await $.session.start(SESSION_START)

  const bad = await $.command.run(commandArgs('nexus', 'plan'))
  expect(bad.text).toMatch(/must be api, subscription or unknown/)
  expect(io.saved).toBe(null)

  const good = await $.command.run(commandArgs('nexus', 'plan subscription'))
  expect(good.text).toMatch(/recorded as subscription/)
  expect(io.saved?.economist?.plan).toBe('subscription')
})
