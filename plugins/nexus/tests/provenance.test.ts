/**
 * Research Verifier and Context Navigator, through the real engine.
 *
 * A separate file from `nexus.test.ts` only to keep each readable; the kit runs
 * every `*.test.ts` in the plugin.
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

const BASE_ENABLED = {
  promptArchitect: true,
  router: false,
  workspace: true,
  dashboard: true,
  critic: false,
  guardian: true,
  economist: true,
  navigator: true,
  verifier: false,
  timeMachine: false,
}

const SETTINGS = {
  enabled: BASE_ENABLED,
  router: { mode: 'balanced', neverDowngradeBelowSession: false, explain: false },
  promptArchitect: { mode: 'auto', minLength: 25 },
  economist: { pricesPerMTok: {}, plan: 'unknown' as 'api' | 'subscription' | 'unknown' },
}

type Settings = typeof SETTINGS

const VERIFIER_ON: Settings = { ...SETTINGS, enabled: { ...BASE_ENABLED, verifier: true } }

function submitArgs(text: string) {
  return { text, wait: false, origin: COMPOSER }
}

function commandArgs(command: string, args: string) {
  return { command, args, origin: COMPOSER, presentation: { isFullscreen: false, columns: 100 } }
}

/**
 * Stubs with a store that behaves like one.
 *
 * The checkpoint tests need a real read-after-write: the value `/nexus
 * checkpoint` writes has to be visible to `/nexus recall`, which a fixed stub
 * cannot model.
 */
function stubs(on: On, settings: Settings, contextPercent = 30) {
  const saved = new Map<string, unknown>()

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('store.get', (_$, e) => ({ value: e.key === 'settings' ? settings : saved.get(e.key) }))
  on('store.set', (_$, e) => {
    saved.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.model', () => ({ value: 'claude-sonnet-5' }))
  on('session.root', () => ({ value: PROJECT_ROOT }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: contextPercent * 2000, window: 200_000, percent: contextPercent },
      rateLimits: [{ kind: 'five_hour' as const, percentUsed: 20 }],
    },
  }))
  on('ui.log', () => ({ value: undefined }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))

  return saved
}

/** A turn that reads a file and then answers. */
async function readingTurn($: Engine, turnId: string, answer: string, readFile: string | null) {
  const text = 'What is the retry limit?'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId, text })
  if (readFile !== null) await $.tool.call({ tool: 'Read', file_path: readFile })
  await $.turn.complete({
    turnId,
    reason: 'answer',
    answer,
    durationMs: 50,
    isAborted: false,
  })
}

const CLAIM = 'The retry limit is three, which is defined in config.ts near the top.'

// --- Research Verifier ----------------------------------------------------

test('the verifier cites a file the session really read', BUDGET, async ($, on) => {
  stubs(on, VERIFIER_ON)
  on('tool.call', () => ({ result: 'const RETRY = 3' }))

  await $.session.start(SESSION_START)
  await readingTurn($, 'V1', CLAIM, '/work/project/src/config.ts')

  const out = await $.command.run(commandArgs('nexus', 'sources'))
  expect(out.text).toMatch(/direct-evidence/)
  expect(out.text).toMatch(/config\.ts/)
  expect(out.text).toMatch(/cannot cite a source it did not see/)
})

test('the verifier refuses to cite a file the session never read', BUDGET, async ($, on) => {
  stubs(on, VERIFIER_ON)
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  await readingTurn($, 'V2', CLAIM, null)

  const out = await $.command.run(commandArgs('nexus', 'sources'))
  expect(out.text).toMatch(/unsupported/)
  expect(out.text).toMatch(/not read in this session/)
  expect(out.text).toMatch(/read no files or URLs/)
})

test('the verifier writes claim nodes with supports edges into the graph', BUDGET, async ($, on) => {
  stubs(on, VERIFIER_ON)
  on('tool.call', () => ({ result: 'const RETRY = 3' }))

  await $.session.start(SESSION_START)
  await readingTurn($, 'V3', CLAIM, '/work/project/src/config.ts')

  const graph = await $.command.run(commandArgs('nexus', 'graph'))
  expect(graph.text).toMatch(/claim/)
  expect(graph.text).toMatch(/supports/)
})

test('the verifier does nothing when its module is off', BUDGET, async ($, on) => {
  stubs(on, SETTINGS)
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  await readingTurn($, 'V4', CLAIM, '/work/project/src/config.ts')

  const out = await $.command.run(commandArgs('nexus', 'sources'))
  expect(out.text).toMatch(/verifier module is off/)

  const graph = await $.command.run(commandArgs('nexus', 'graph'))
  expect(graph.text).not.toContain('supports')
})

// --- Context Navigator ----------------------------------------------------

test('/nexus context reports health and states it never injects', BUDGET, async ($, on) => {
  stubs(on, SETTINGS)
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  const text = 'Have a look at the upload client'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'N1', text })
  await $.tool.call({ tool: 'Read', file_path: '/work/project/src/upload.ts' })

  const out = await $.command.run(commandArgs('nexus', 'context'))
  expect(out.text).toMatch(/context health/)
  expect(out.text).toMatch(/upload\.ts/)
  expect(out.text).toMatch(/never adds this to a prompt by itself/)
})

test('context health advises a checkpoint when the window is tight', BUDGET, async ($, on) => {
  stubs(on, SETTINGS, 80)
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  const text = 'Have a look at the upload client'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'N1b', text })

  const out = await $.command.run(commandArgs('nexus', 'context'))
  expect(out.text).toMatch(/status\s+tight/)
  expect(out.text).toMatch(/\/nexus checkpoint/)
})

test('/nexus checkpoint saves, and /nexus recall reads it back', BUDGET, async ($, on) => {
  stubs(on, SETTINGS)
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  const text = 'Refactor the upload client'
  await $.prompt.submit(submitArgs(text))
  await $.turn.start({ turnId: 'N2', text })
  await $.tool.call({ tool: 'Edit', file_path: '/work/project/src/upload.ts', old_string: 'a', new_string: 'b' })

  const made = await $.command.run(commandArgs('nexus', 'checkpoint before the refactor'))
  expect(made.text).toMatch(/checkpoint saved as "before the refactor"/)

  const recalled = await $.command.run(commandArgs('nexus', 'recall'))
  expect(recalled.text).toMatch(/before the refactor/)
  expect(recalled.text).toMatch(/upload\.ts/)
  expect(recalled.text).toMatch(/Claude has not read it/)
})

test('/nexus recall with no checkpoint explains how to make one', BUDGET, async ($, on) => {
  stubs(on, SETTINGS)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'recall'))
  expect(out.text).toMatch(/no checkpoint saved/)
  expect(out.text).toMatch(/\/nexus checkpoint/)
})

test('a persisted checkpoint carries no prompt text', BUDGET, async ($, on) => {
  const saved = stubs(on, SETTINGS)

  await $.session.start(SESSION_START)
  await $.prompt.submit(submitArgs('something confidential about the acquisition'))
  await $.command.run(commandArgs('nexus', 'checkpoint'))

  const stored = JSON.stringify(saved.get('checkpoints'))
  expect(stored).not.toContain('something confidential')
  // It is a digest, so it still records that a prompt happened.
  expect(stored).toContain('prompts')
})

test('/nexus context says the module is off when it is', BUDGET, async ($, on) => {
  stubs(on, { ...SETTINGS, enabled: { ...BASE_ENABLED, navigator: false } })
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'context'))
  expect(out.text).toMatch(/navigator module is off/)
})
