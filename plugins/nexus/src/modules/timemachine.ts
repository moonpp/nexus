/**
 * Module 10 — Time Machine.
 *
 * Milestones, validated changes, and read-only Git history.
 *
 * ## This module is why NEXUS can run a subprocess at all
 *
 * Every other module reaches nothing outside the mods API's safe namespaces.
 * Git history cannot be read without running `git`, so Time Machine adds
 * `$.process.run` to NEXUS's footprint. That is a security-relevant change and
 * it is made deliberately rather than quietly:
 *
 *   - The module is **off by default**.
 *   - Only commands on the allowlist below can be built, and
 *     `isReadOnlyGit` is the only way `register.ts` constructs an argv.
 *   - The allowlist contains **no mutating subcommand**. There is no `reset`,
 *     `checkout`, `clean`, `restore`, `rebase`, `push`, `commit` or `rm`, and
 *     `assertReadOnlyGit` throws rather than returning a command it does not
 *     recognise. The brief's requirement — "never reset, delete, or overwrite
 *     user work without explicit confirmation" — is met by making the
 *     destructive operations *unconstructable*, not by asking first.
 *   - `/nexus perms` and `scripts/validate.mjs` both name the expansion.
 *
 * Nothing here writes to the repository, stages anything, or changes a ref.
 * Time Machine reads history and compares revisions; restoring a revision is
 * the user's own `git` command to run.
 */

import type { GraphNode, SessionGraph } from './graph.ts'

// --- The safety boundary --------------------------------------------------

/**
 * Git subcommands Time Machine may run, each with the exact arguments.
 *
 * Fixed argument lists rather than a template, so nothing a caller supplies
 * can become a flag. The only user-supplied values are a commit-ish and a
 * path, and both are passed after `--` or validated below.
 */
export type GitQuery =
  /** Working-tree state, machine-readable. */
  | { kind: 'status' }
  /** Recent commits, newest first. */
  | { kind: 'log'; limit: number }
  /** Per-file insertions and deletions for the working tree. */
  | { kind: 'diffstat' }
  /** Per-file insertions and deletions for one commit. */
  | { kind: 'commit-diffstat'; commit: string }
  /** The current branch name. */
  | { kind: 'branch' }
  /** A unified diff of one file in the working tree. */
  | { kind: 'file-diff'; path: string }

/**
 * A commit-ish: a hash, a tag, `HEAD`, `HEAD~3`. No flags, no spaces.
 *
 * The first character is deliberately a narrower class than the rest. A
 * hyphen is legitimate inside a reference (`feature-auth`) but a reference
 * *starting* with one would be handed to git as an option — `git show -x`
 * rather than `git show <rev>`. Anchoring the first character closes that,
 * and a test asserts it for `-x` and `--exec=…`.
 */
const COMMITISH = /^[A-Za-z0-9_][A-Za-z0-9_./^~@{}-]{0,99}$/

/** A path with no leading dash, so it cannot be read as a flag. */
const SAFE_PATH = /^[^-][^\0]{0,400}$/

/**
 * Build the argv for a query, or throw.
 *
 * Throws rather than returning a fallback: a caller that passes something
 * unexpected must fail loudly, not silently run a different command.
 */
export function assertReadOnlyGit(query: GitQuery): string[] {
  switch (query.kind) {
    case 'status':
      return ['git', 'status', '--porcelain=v1', '--untracked-files=normal']
    case 'branch':
      return ['git', 'rev-parse', '--abbrev-ref', 'HEAD']
    case 'log': {
      const limit = Math.max(1, Math.min(Math.trunc(query.limit), 100))
      // %x1f is a unit separator, so a subject containing a tab or pipe is safe.
      return ['git', 'log', `--max-count=${limit}`, '--date=iso-strict', '--format=%H%x1f%an%x1f%ad%x1f%s']
    }
    case 'diffstat':
      return ['git', 'diff', '--numstat', 'HEAD']
    case 'commit-diffstat': {
      if (!COMMITISH.test(query.commit)) {
        throw new Error(`Time Machine: "${query.commit}" is not a valid commit reference`)
      }
      return ['git', 'show', '--numstat', '--format=', query.commit]
    }
    case 'file-diff': {
      if (!SAFE_PATH.test(query.path)) {
        throw new Error('Time Machine: that path cannot be passed to git safely')
      }
      // `--` ends option parsing, so the path can never be read as a flag.
      return ['git', 'diff', '--unified=3', 'HEAD', '--', query.path]
    }
  }
}

/** Subcommands that change the repository. Present only to be asserted against. */
export const MUTATING_SUBCOMMANDS: readonly string[] = [
  'add', 'am', 'apply', 'branch', 'checkout', 'cherry-pick', 'clean', 'commit',
  'fetch', 'filter-branch', 'gc', 'init', 'merge', 'mv', 'pull', 'push',
  'rebase', 'reflog', 'remote', 'reset', 'restore', 'revert', 'rm', 'stash',
  'switch', 'tag', 'update-ref', 'worktree',
]

/**
 * Whether an argv is one Time Machine could have produced.
 *
 * Used as a belt-and-braces assertion at the call site and in tests: the type
 * system already prevents an arbitrary argv reaching `$.process.run`, and this
 * makes the property checkable at runtime too.
 */
export function isReadOnlyGit(argv: readonly string[]): boolean {
  if (argv[0] !== 'git') return false
  const sub = argv[1]
  if (sub === undefined) return false
  if (MUTATING_SUBCOMMANDS.includes(sub)) return false
  return ['status', 'log', 'diff', 'show', 'rev-parse'].includes(sub)
}

// --- Parsing --------------------------------------------------------------

export interface WorkingTreeEntry {
  /** Two-character porcelain status, e.g. ` M`, `??`, `A `. */
  code: string
  path: string
  staged: boolean
  untracked: boolean
}

/** Parse `git status --porcelain=v1`. */
export function parseStatus(stdout: string): WorkingTreeEntry[] {
  const out: WorkingTreeEntry[] = []
  for (const line of stdout.split('\n')) {
    if (line.length < 4) continue
    const code = line.slice(0, 2)
    let path = line.slice(3).trim()
    // A rename is `R  old -> new`; record the destination.
    const arrow = path.indexOf(' -> ')
    if (arrow >= 0) path = path.slice(arrow + 4)
    if (path === '') continue
    out.push({
      code,
      path,
      staged: code[0] !== ' ' && code[0] !== '?',
      untracked: code === '??',
    })
  }
  return out
}

export interface Commit {
  hash: string
  author: string
  date: string
  subject: string
}

/** Parse the `%H%x1f%an%x1f%ad%x1f%s` log format. */
export function parseLog(stdout: string): Commit[] {
  const out: Commit[] = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const [hash, author, date, ...rest] = line.split('')
    if (hash === undefined || author === undefined || date === undefined) continue
    out.push({ hash, author, date, subject: rest.join('') })
  }
  return out
}

export interface FileDelta {
  path: string
  /** Null for a binary file, which git reports as `-`. */
  added: number | null
  removed: number | null
}

/** Parse `git diff --numstat` / `git show --numstat`. */
export function parseNumstat(stdout: string): FileDelta[] {
  const out: FileDelta[] = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [added, removed, ...pathParts] = parts
    const path = pathParts.join('\t')
    if (path === '') continue
    out.push({
      path,
      added: added === '-' ? null : Number.parseInt(added ?? '0', 10),
      removed: removed === '-' ? null : Number.parseInt(removed ?? '0', 10),
    })
  }
  return out
}

/** Total insertions and deletions across a diff. */
export function totalDelta(deltas: readonly FileDelta[]): { files: number; added: number; removed: number } {
  return {
    files: deltas.length,
    added: deltas.reduce((n, d) => n + (d.added ?? 0), 0),
    removed: deltas.reduce((n, d) => n + (d.removed ?? 0), 0),
  }
}

// --- Milestones from the graph -------------------------------------------

export interface Milestone {
  at: number
  kind: 'change' | 'validated-change' | 'test-pass' | 'test-fail' | 'refusal'
  label: string
  /** Whether NEXUS observed this or correlated it. */
  provenance: 'observed' | 'inferred'
  /** For an inferred milestone, why. */
  basis: string | null
}

/**
 * Significant moments in the session, from the graph.
 *
 * A **validated change** is a change followed by a test run that did not
 * error. That is a temporal correlation, not a causal fact — the test may not
 * cover the change at all — so it is marked `inferred` and carries its basis.
 * Calling it "validated" without that caveat would be exactly the kind of
 * claim the brief forbids.
 */
export function milestones(graph: SessionGraph): Milestone[] {
  const out: Milestone[] = []

  const tests = graph.search({ kinds: ['test'] })
  const failedTest = (node: GraphNode): boolean =>
    (graph.detail(node.id)?.incoming ?? []).some((i) => i.node.kind === 'error')

  const passingTests = tests.filter((t) => !failedTest(t)).sort((a, b) => a.at - b.at)

  for (const change of graph.search({ kinds: ['change'] })) {
    const laterPass = passingTests.find((t) => t.at > change.at)
    if (laterPass !== undefined) {
      out.push({
        at: change.at,
        kind: 'validated-change',
        label: change.label,
        provenance: 'inferred',
        basis: `a test run at ${new Date(laterPass.at).toISOString()} passed after this change; whether it covers the change is not known`,
      })
    } else {
      out.push({
        at: change.at,
        kind: 'change',
        label: change.label,
        provenance: 'observed',
        basis: null,
      })
    }
  }

  for (const test of tests) {
    out.push({
      at: test.at,
      kind: failedTest(test) ? 'test-fail' : 'test-pass',
      label: test.label,
      provenance: 'observed',
      basis: null,
    })
  }

  for (const error of graph.search({ kinds: ['error'] })) {
    if (!error.label.startsWith('refused:')) continue
    out.push({ at: error.at, kind: 'refusal', label: error.label, provenance: 'observed', basis: null })
  }

  return out.sort((a, b) => a.at - b.at)
}

// --- Rendering ------------------------------------------------------------

const MARK: Record<Milestone['kind'], string> = {
  change: '•',
  'validated-change': '~',
  'test-pass': '=',
  'test-fail': '✖',
  refusal: '⊘',
}

export interface HistoryView {
  /** Null when the directory is not a Git repository. */
  git: {
    branch: string
    commits: Commit[]
    working: WorkingTreeEntry[]
    delta: { files: number; added: number; removed: number }
  } | null
  /** Why Git data is absent, when it is. */
  gitUnavailable: string | null
  milestones: Milestone[]
}

/** `/nexus history` — milestones plus read-only Git state. */
export function renderHistory(view: HistoryView): string {
  const lines: string[] = ['NEXUS time machine', '']

  if (view.git === null) {
    lines.push(`  git  ${view.gitUnavailable ?? 'not available'}`)
  } else {
    lines.push(`  branch          ${view.git.branch}`)
    lines.push(
      `  working tree    ${view.git.delta.files} file(s), +${view.git.delta.added} −${view.git.delta.removed}`,
    )

    if (view.git.working.length > 0) {
      lines.push('')
      lines.push('  uncommitted')
      for (const entry of view.git.working.slice(0, 15)) {
        lines.push(`    ${entry.code} ${entry.path}${entry.untracked ? '  (untracked)' : ''}`)
      }
    }

    if (view.git.commits.length > 0) {
      lines.push('')
      lines.push('  recent commits')
      for (const commit of view.git.commits) {
        lines.push(`    ${commit.hash.slice(0, 8)}  ${commit.date.slice(0, 10)}  ${commit.subject}`)
      }
    }
  }

  lines.push('')
  if (view.milestones.length === 0) {
    lines.push('  no session milestones recorded yet')
  } else {
    lines.push('  session milestones')
    for (const milestone of view.milestones.slice(-15)) {
      lines.push(`    ${MARK[milestone.kind]} ${milestone.kind.padEnd(17)} ${milestone.label}`)
      if (milestone.basis !== null) lines.push(`        ~ ${milestone.basis}`)
    }
    lines.push('')
    lines.push('    = observed   ~ inferred (a correlation, which may be wrong)')
  }

  lines.push('')
  lines.push('  Time Machine only ever runs read-only git commands: status, log,')
  lines.push('  diff, show, rev-parse. It cannot reset, check out, clean, stash or')
  lines.push('  commit — those subcommands are not constructable. To restore a')
  lines.push('  revision, run the git command yourself.')

  return lines.join('\n')
}

/** `/nexus diff <path>` — one file's working-tree diff. */
export function renderDiff(path: string, diff: string, delta: FileDelta | null): string {
  const lines: string[] = [`NEXUS diff — ${path}`, '']

  if (delta !== null) {
    lines.push(`  +${delta.added ?? 0} −${delta.removed ?? 0}`)
    lines.push('')
  }

  if (diff.trim() === '') {
    lines.push('  No uncommitted changes to this file.')
    return lines.join('\n')
  }

  // Bounded: a huge diff must not flood the transcript.
  const body = diff.split('\n')
  for (const line of body.slice(0, 200)) lines.push(`  ${line}`)
  if (body.length > 200) lines.push(`  … ${body.length - 200} more line(s); run git diff for the rest`)

  return lines.join('\n')
}
