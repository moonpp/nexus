/**
 * Time Machine, through the real engine.
 *
 * Time Machine is the only part of NEXUS that can start a subprocess, so these
 * tests are about the boundary rather than the feature: nothing runs while the
 * module is off, and what does run is read-only git.
 *
 * STATUS: executed and passing under `claude plugin test` on Claude Code
 * 2.1.295, 2026-10-09.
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

const TIME_MACHINE_ON: Settings = { ...SETTINGS, enabled: { ...BASE_ENABLED, timeMachine: true } }

function commandArgs(command: string, args: string) {
  return { command, args, origin: COMPOSER, presentation: { isFullscreen: false, columns: 100 } }
}

interface GitReply {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Stubs that record every argv the mod asked to run, so the subprocess
 * boundary can be asserted rather than assumed.
 */
function stubs(on: On, settings: Settings, git: Record<string, GitReply> = {}) {
  const ran: string[][] = []

  on('session.start', () => ({ cwd: PROJECT_ROOT }))
  on('store.get', () => ({ value: settings }))
  on('store.set', () => ({ value: undefined }))
  on('store.delete', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'nexus' } }))
  on('session.model', () => ({ value: 'claude-sonnet-5' }))
  on('session.root', () => ({ value: PROJECT_ROOT }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [] } }))
  on('ui.log', () => ({ value: undefined }))
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    ran.push(argv)
    const sub = argv[1] ?? ''
    const fallback: GitReply = { exitCode: 0, stdout: '', stderr: '' }
    return { value: { ...(git[sub] ?? fallback), isStdoutTruncated: false, isStderrTruncated: false } }
  })

  return ran
}

/** The unit separator the log format uses, so a subject may contain anything. */
const US = String.fromCharCode(31)

const GIT: Record<string, GitReply> = {
  'rev-parse': { exitCode: 0, stdout: 'feature/auth\n', stderr: '' },
  status: { exitCode: 0, stdout: ' M src/a.ts\n?? scratch.txt\n', stderr: '' },
  log: {
    exitCode: 0,
    stdout: `abc1234def${US}Ada${US}2026-10-09T10:00:00+00:00${US}Fix the parser\n`,
    stderr: '',
  },
  diff: { exitCode: 0, stdout: '12\t3\tsrc/a.ts\n', stderr: '' },
}

/** Git subcommands that would change the repository. None may ever appear. */
const MUTATING = [
  'reset', 'checkout', 'clean', 'restore', 'rebase', 'push', 'commit',
  'rm', 'add', 'stash', 'merge', 'switch', 'revert', 'tag', 'update-ref',
]

// --- Off by default -------------------------------------------------------

test('Time Machine is off by default and starts no subprocess', BUDGET, async ($, on) => {
  const ran = stubs(on, SETTINGS)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'history'))
  expect(out.text).toMatch(/Time Machine module is off/)
  expect(out.text).toMatch(/only module that runs a subprocess/)
  expect(ran.length).toBe(0)
})

test('/nexus diff starts no subprocess while the module is off', BUDGET, async ($, on) => {
  const ran = stubs(on, SETTINGS)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'diff src/a.ts'))
  expect(out.text).toMatch(/Time Machine module is off/)
  expect(ran.length).toBe(0)
})

// --- What it runs when it is on -------------------------------------------

test('/nexus history runs only read-only git subcommands', BUDGET, async ($, on) => {
  const ran = stubs(on, TIME_MACHINE_ON, GIT)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'history'))

  expect(ran.length > 0).toBe(true)
  for (const argv of ran) {
    expect(argv[0]).toBe('git')
    expect(MUTATING).not.toContain(argv[1])
  }

  expect(out.text).toMatch(/branch\s+feature\/auth/)
  expect(out.text).toMatch(/scratch\.txt/)
  expect(out.text).toMatch(/Fix the parser/)
  expect(out.text).toMatch(/cannot reset, check out, clean, stash or/)
})

test('a directory that is not a repository is reported, not failed', BUDGET, async ($, on) => {
  stubs(on, TIME_MACHINE_ON, {
    'rev-parse': { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' },
  })
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'history'))
  expect(out.text).toMatch(/not a git repository/)
})

test('/nexus diff passes the path after a -- separator', BUDGET, async ($, on) => {
  const ran = stubs(on, TIME_MACHINE_ON, {
    diff: { exitCode: 0, stdout: '--- a/src/a.ts\n+++ b/src/a.ts\n+added line\n', stderr: '' },
  })
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'diff src/a.ts'))

  const diffCall = ran.find((argv) => argv[1] === 'diff' && argv.includes('--'))
  expect(diffCall).toBeDefined()
  const separator = (diffCall ?? []).indexOf('--')
  expect((diffCall ?? [])[separator + 1]).toBe('src/a.ts')
  expect(out.text).toMatch(/added line/)
})

test('a path that looks like a flag is refused before any subprocess starts', BUDGET, async ($, on) => {
  const ran = stubs(on, TIME_MACHINE_ON, GIT)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'diff --output=/etc/passwd'))
  expect(out.text).toMatch(/cannot be passed to git safely/)
  expect(ran.length).toBe(0)
})

test('/nexus diff with no path asks for one rather than running anything', BUDGET, async ($, on) => {
  const ran = stubs(on, TIME_MACHINE_ON, GIT)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'diff'))
  expect(out.text).toMatch(/needs a file path/)
  expect(ran.length).toBe(0)
})

test('session milestones appear alongside the git state', BUDGET, async ($, on) => {
  stubs(on, TIME_MACHINE_ON, GIT)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('tool.call', () => ({ result: 'ok' }))

  await $.session.start(SESSION_START)
  const text = 'Edit the parser and run the tests'
  await $.prompt.submit({ text, wait: false, origin: COMPOSER })
  await $.turn.start({ turnId: 'TM1', text })
  await $.tool.call({ tool: 'Edit', file_path: '/work/project/src/parser.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })

  const out = await $.command.run(commandArgs('nexus', 'history'))
  expect(out.text).toMatch(/session milestones/)
  expect(out.text).toMatch(/validated-change/)
  expect(out.text).toMatch(/= observed\s+~ inferred/)
})

test('/nexus perms states the subprocess expansion plainly', BUDGET, async ($, on) => {
  stubs(on, SETTINGS)
  await $.session.start(SESSION_START)

  const out = await $.command.run(commandArgs('nexus', 'perms'))
  expect(out.text).toMatch(/\$\.process\.run/)
  expect(out.text).toMatch(/READ-ONLY git queries, for Time Machine only/)
  expect(out.text).toMatch(/OFF by default/)
  expect(out.text).toMatch(/not constructable/)
  // The claims that remain absolute stay absolute.
  expect(out.text).toMatch(/no network of any/)
  expect(out.text).toMatch(/no analytics/)
})
