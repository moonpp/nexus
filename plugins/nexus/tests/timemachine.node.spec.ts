/**
 * Time Machine tests.
 *
 * This module is the only part of NEXUS that can run a subprocess, so the
 * first block is the one that matters: no mutating git command can be
 * constructed, and no caller-supplied string can become a flag.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import {
  MUTATING_SUBCOMMANDS,
  assertReadOnlyGit,
  isReadOnlyGit,
  milestones,
  parseLog,
  parseNumstat,
  parseStatus,
  renderDiff,
  renderHistory,
  totalDelta,
  type GitQuery,
} from '../src/modules/timemachine.ts'

const NOW = 1_700_000_000_000

// --- The safety boundary --------------------------------------------------

const ALL_QUERIES: GitQuery[] = [
  { kind: 'status' },
  { kind: 'branch' },
  { kind: 'log', limit: 10 },
  { kind: 'diffstat' },
  { kind: 'commit-diffstat', commit: 'HEAD~2' },
  { kind: 'file-diff', path: 'src/a.ts' },
]

test('every constructable git command is read-only', () => {
  for (const query of ALL_QUERIES) {
    const argv = assertReadOnlyGit(query)
    assert.equal(argv[0], 'git')
    assert.ok(isReadOnlyGit(argv), `${argv.join(' ')} must be read-only`)
  }
})

test('no constructable command names a mutating subcommand', () => {
  for (const query of ALL_QUERIES) {
    const argv = assertReadOnlyGit(query)
    for (const arg of argv) {
      assert.ok(
        !MUTATING_SUBCOMMANDS.includes(arg),
        `${argv.join(' ')} contains the mutating subcommand "${arg}"`,
      )
    }
  }
})

test('isReadOnlyGit rejects every mutating subcommand', () => {
  for (const sub of MUTATING_SUBCOMMANDS) {
    assert.equal(isReadOnlyGit(['git', sub]), false, `git ${sub} must be rejected`)
  }
  // The specific ones the brief names.
  for (const argv of [
    ['git', 'reset', '--hard'],
    ['git', 'checkout', '.'],
    ['git', 'clean', '-fd'],
    ['git', 'push', '--force'],
    ['git', 'commit', '-m', 'x'],
    ['git', 'rm', '-r', '.'],
  ]) {
    assert.equal(isReadOnlyGit(argv), false, argv.join(' '))
  }
})

test('isReadOnlyGit rejects anything that is not git', () => {
  assert.equal(isReadOnlyGit(['rm', '-rf', '/']), false)
  assert.equal(isReadOnlyGit(['sh', '-c', 'git status']), false)
  assert.equal(isReadOnlyGit([]), false)
  assert.equal(isReadOnlyGit(['git']), false)
})

test('a commit reference containing a flag is refused', () => {
  for (const commit of ['--exec=rm -rf /', '-x', 'HEAD; rm -rf /', 'HEAD && echo', 'a b']) {
    assert.throws(
      () => assertReadOnlyGit({ kind: 'commit-diffstat', commit }),
      /not a valid commit reference/,
      commit,
    )
  }
})

test('an ordinary commit reference is accepted', () => {
  for (const commit of ['HEAD', 'HEAD~3', 'HEAD^', 'abc1234', 'v1.2.3', 'main@{upstream}']) {
    const argv = assertReadOnlyGit({ kind: 'commit-diffstat', commit })
    assert.ok(argv.includes(commit))
  }
})

test('a path that starts with a dash is refused, so it cannot be a flag', () => {
  assert.throws(() => assertReadOnlyGit({ kind: 'file-diff', path: '--output=/etc/passwd' }), /cannot be passed/)
  assert.throws(() => assertReadOnlyGit({ kind: 'file-diff', path: '-x' }), /cannot be passed/)
})

test('a file diff always ends option parsing with --', () => {
  const argv = assertReadOnlyGit({ kind: 'file-diff', path: 'src/a.ts' })
  const dashdash = argv.indexOf('--')
  assert.ok(dashdash > 0, 'there is a -- separator')
  assert.equal(argv[dashdash + 1], 'src/a.ts', 'the path comes after it')
})

test('the log limit is clamped rather than trusted', () => {
  assert.ok(assertReadOnlyGit({ kind: 'log', limit: 10_000 }).includes('--max-count=100'))
  assert.ok(assertReadOnlyGit({ kind: 'log', limit: -5 }).includes('--max-count=1'))
  assert.ok(assertReadOnlyGit({ kind: 'log', limit: 3.7 }).includes('--max-count=3'))
})

test('the module exposes no way to build an arbitrary argv', () => {
  // `assertReadOnlyGit` takes a closed union, so there is no string path from
  // a caller to the command name. This is a reminder in test form.
  const keys = ALL_QUERIES.map((q) => q.kind)
  assert.deepEqual(new Set(keys).size, ALL_QUERIES.length)
})

// --- Parsing --------------------------------------------------------------

test('parseStatus reads porcelain v1, including renames and untracked', () => {
  const entries = parseStatus(
    [
      ' M src/a.ts',
      'A  src/new.ts',
      '?? scratch.txt',
      'R  src/old.ts -> src/renamed.ts',
      'MM src/both.ts',
      '',
    ].join('\n'),
  )

  assert.equal(entries.length, 5)
  assert.deepEqual(entries[0], { code: ' M', path: 'src/a.ts', staged: false, untracked: false })
  assert.equal(entries[1]?.staged, true)
  assert.equal(entries[2]?.untracked, true)
  assert.equal(entries[3]?.path, 'src/renamed.ts', 'a rename records the destination')
  assert.equal(entries[4]?.staged, true)
})

test('parseStatus ignores blank and truncated lines', () => {
  assert.deepEqual(parseStatus(''), [])
  assert.deepEqual(parseStatus('\n\n M\n'), [])
})

test('parseLog reads the unit-separated format', () => {
  const stdout = [
    'abc123Ada2026-10-09T10:00:00+00:00Fix the parser',
    'def456Grace2026-10-08T09:00:00+00:00Add a test',
  ].join('\n')

  const commits = parseLog(stdout)
  assert.equal(commits.length, 2)
  assert.equal(commits[0]?.hash, 'abc123')
  assert.equal(commits[0]?.author, 'Ada')
  assert.equal(commits[0]?.subject, 'Fix the parser')
})

test('parseLog survives a subject containing a tab or a pipe', () => {
  const commits = parseLog('abcAda2026-10-09Fix\ta|b thing')
  assert.equal(commits[0]?.subject, 'Fix\ta|b thing')
})

test('parseNumstat reads counts and handles binary files', () => {
  const deltas = parseNumstat(['12\t3\tsrc/a.ts', '-\t-\tassets/logo.png', '0\t7\tsrc/b.ts'].join('\n'))
  assert.equal(deltas.length, 3)
  assert.deepEqual(deltas[0], { path: 'src/a.ts', added: 12, removed: 3 })
  assert.deepEqual(deltas[1], { path: 'assets/logo.png', added: null, removed: null })
})

test('parseNumstat handles a path containing a tab', () => {
  const deltas = parseNumstat('1\t1\tsrc/odd\tname.ts')
  assert.equal(deltas[0]?.path, 'src/odd\tname.ts')
})

test('totalDelta sums, counting a binary file as zero lines', () => {
  const totals = totalDelta(parseNumstat(['12\t3\ta.ts', '-\t-\tb.png'].join('\n')))
  assert.deepEqual(totals, { files: 2, added: 12, removed: 3 })
})

test('parsers return empty rather than throwing on rubbish', () => {
  assert.deepEqual(parseLog('not a log'), [])
  assert.deepEqual(parseNumstat('nonsense'), [])
})

// --- Milestones -----------------------------------------------------------

function graphWith(options: { testPasses?: boolean } = {}): SessionGraph {
  const graph = new SessionGraph({ maxNodes: 500, storeContent: true, redactSecrets: false })
  const c = new Collector(graph)
  let t = NOW - 60_000
  const at = () => (t += 1000)

  c.onSessionStart({ cwd: '/w', model: 'm', surface: 'terminal', at: at() })
  c.onTurnStart({ turnId: 'T', text: 'work', at: at() })
  c.onRequest({ turnId: 'T', index: 0, model: 'm', at: at() })
  c.onToolCall({ tool: 'Edit', args: { file_path: '/w/src/a.ts', new_string: 'x' }, turnId: 'T', at: at() })

  const run = c.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'T', at: at() })
  if (options.testPasses !== true) {
    c.onToolResult({ toolNodeId: run.id, tool: 'Bash', isError: true, denied: false, message: 'x', turnId: 'T', at: at() })
  }

  return graph
}

test('a change followed by a passing test is a validated change, marked inferred', () => {
  const found = milestones(graphWith({ testPasses: true }))
  const validated = found.find((m) => m.kind === 'validated-change')
  assert.ok(validated)
  assert.equal(validated.provenance, 'inferred')
  assert.match(validated.basis ?? '', /whether it covers the change is not known/)
})

test('a change with no passing test afterwards is a plain observed change', () => {
  const found = milestones(graphWith({ testPasses: false }))
  const change = found.find((m) => m.kind === 'change')
  assert.ok(change)
  assert.equal(change.provenance, 'observed')
  assert.equal(change.basis, null)
  assert.ok(!found.some((m) => m.kind === 'validated-change'))
})

test('a failing test is a milestone of its own', () => {
  assert.ok(milestones(graphWith({ testPasses: false })).some((m) => m.kind === 'test-fail'))
  assert.ok(milestones(graphWith({ testPasses: true })).some((m) => m.kind === 'test-pass'))
})

test('milestones come back in time order', () => {
  const times = milestones(graphWith({ testPasses: true })).map((m) => m.at)
  assert.deepEqual(times, [...times].sort((a, b) => a - b))
})

test('an empty graph yields no milestones', () => {
  assert.deepEqual(milestones(new SessionGraph({ maxNodes: 10, storeContent: true, redactSecrets: false })), [])
})

// --- Rendering ------------------------------------------------------------

test('the history report states that mutating commands are unconstructable', () => {
  const out = renderHistory({ git: null, gitUnavailable: 'not a repository', milestones: [] })
  assert.match(out, /only ever runs read-only git commands/)
  assert.match(out, /cannot reset, check out, clean, stash or/)
  assert.match(out, /run the git command yourself/)
})

test('the history report says why git data is absent', () => {
  const out = renderHistory({ git: null, gitUnavailable: 'this directory is not a git repository', milestones: [] })
  assert.match(out, /not a git repository/)
})

test('the history report shows branch, working tree and commits', () => {
  const out = renderHistory({
    git: {
      branch: 'feature/auth',
      commits: parseLog('abc1234Ada2026-10-09T10:00:00+00:00Fix the parser'),
      working: parseStatus(' M src/a.ts\n?? scratch.txt'),
      delta: totalDelta(parseNumstat('12\t3\tsrc/a.ts')),
    },
    gitUnavailable: null,
    milestones: milestones(graphWith({ testPasses: true })),
  })

  assert.match(out, /branch\s+feature\/auth/)
  assert.match(out, /\+12 −3/)
  assert.match(out, /scratch\.txt.*untracked/)
  assert.match(out, /abc1234\s+2026-10-09\s+Fix the parser/)
  assert.match(out, /session milestones/)
  assert.match(out, /= observed\s+~ inferred/)
})

test('the diff report is bounded so a huge diff cannot flood the transcript', () => {
  const huge = Array.from({ length: 1000 }, (_, i) => `+line ${i}`).join('\n')
  const out = renderDiff('src/a.ts', huge, { path: 'src/a.ts', added: 1000, removed: 0 })
  assert.ok(out.split('\n').length < 230, 'truncated')
  assert.match(out, /more line\(s\); run git diff for the rest/)
})

test('an unchanged file says so rather than printing an empty diff', () => {
  assert.match(renderDiff('src/a.ts', '   ', null), /No uncommitted changes/)
})
