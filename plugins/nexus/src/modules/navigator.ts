/**
 * Module 8 — Context Navigator.
 *
 * Checkpoints, session digests, context-health indicators and a file
 * relationship index — all built from the graph, deterministically.
 *
 * ## The constraint that shapes this module
 *
 * The brief is explicit: *"avoid injecting unnecessary context into every
 * request because that can increase costs and invalidate cached prompts."*
 * That rules out the obvious design. A context manager that adds a summary to
 * every prompt would:
 *
 *   - grow the prompt on every turn, and
 *   - change the prompt prefix each time, which **invalidates the prompt
 *     cache** — and `cache_read_input_tokens` is usually the largest share of
 *     a session's tokens, so the "help" would cost far more than it saved.
 *
 * So NEXUS **never injects context automatically**. Nothing here runs on
 * `prompt.submit` or `prompt.context`. Everything is produced on request, by
 * a command the user types, and a checkpoint is only written when asked for.
 * The module's value is recall for the *person*, not padding for the model.
 *
 * ## The digest is a digest, not a summary
 *
 * `digest` reports what the graph observed: files touched, tests run, errors,
 * decisions. It is not a narrative and no model writes it, so it cannot
 * invent. Where a model-written summary would be better prose, it would also
 * be a second-hand account of events NEXUS already holds first-hand.
 */

import type { GraphNode, NodeKind, SessionGraph } from './graph.ts'

// --- Context health -------------------------------------------------------

export type HealthStatus = 'healthy' | 'filling' | 'tight' | 'critical' | 'unknown'

export interface ContextHealth {
  status: HealthStatus
  /** Context-window fill, 0..1, or null when the build reports none. */
  fill: number | null
  /** Plain-language reading. */
  message: string
  /** What to do about it, when there is anything useful to say. */
  advice: string | null
}

/**
 * Read the context window's state.
 *
 * `unknown` when the build reports no figure — NEXUS does not estimate the
 * fill from a message count, because a count says nothing about token size and
 * a wrong gauge is worse than none.
 */
export function contextHealth(fill: number | null): ContextHealth {
  if (fill === null) {
    return {
      status: 'unknown',
      fill: null,
      message: 'This build reports no context-window figure.',
      advice: null,
    }
  }

  const percent = Math.round(fill * 100)

  if (fill >= 0.9) {
    return {
      status: 'critical',
      fill,
      message: `Context is ${percent}% full. Compaction is imminent.`,
      advice:
        'Save a checkpoint now with /nexus checkpoint, so what matters survives compaction in a form you can read back.',
    }
  }
  if (fill >= 0.75) {
    return {
      status: 'tight',
      fill,
      message: `Context is ${percent}% full.`,
      advice: 'A good moment for /nexus checkpoint before the window gets tight.',
    }
  }
  if (fill >= 0.5) {
    return { status: 'filling', fill, message: `Context is ${percent}% full.`, advice: null }
  }
  return { status: 'healthy', fill, message: `Context is ${percent}% full.`, advice: null }
}

// --- File relationship index ----------------------------------------------

export interface FileEntry {
  /** The node's label, which is a shortened path. */
  label: string
  /** The full path when the node recorded one. */
  path: string | null
  reads: number
  writes: number
  /** When this file was last touched. */
  lastAt: number
  /** Other files touched in the same turns as this one. */
  relatedLabels: string[]
}

/**
 * Index the files the session touched, with how they relate.
 *
 * `relatedLabels` is a co-occurrence relationship — two files touched in the
 * same turn — and is therefore an **inference**, not a dependency. It is
 * labelled as such wherever it is shown. A real dependency would need to parse
 * imports, which NEXUS does not do.
 */
export function fileIndex(graph: SessionGraph): FileEntry[] {
  const files = graph.search({ kinds: ['file'] })
  const entries: FileEntry[] = []

  // Which files each turn touched, for the co-occurrence relationship.
  const byTurn = new Map<string, Set<string>>()
  for (const file of files) {
    const detail = graph.detail(file.id)
    if (detail === null) continue
    for (const { node } of detail.incoming) {
      if (node.turnId === undefined) continue
      let set = byTurn.get(node.turnId)
      if (set === undefined) {
        set = new Set()
        byTurn.set(node.turnId, set)
      }
      set.add(file.id)
    }
  }

  for (const file of files) {
    const detail = graph.detail(file.id)
    if (detail === null) continue

    const reads = detail.incoming.filter((i) => i.edge.kind === 'reads-from').length
    const writes = detail.incoming.filter((i) => i.edge.kind === 'modifies').length
    const lastAt = detail.incoming.reduce((max, i) => Math.max(max, i.node.at), file.at)

    const related = new Set<string>()
    for (const set of byTurn.values()) {
      if (!set.has(file.id)) continue
      for (const other of set) {
        if (other === file.id) continue
        const node = graph.node(other)
        if (node !== undefined) related.add(node.label)
      }
    }

    entries.push({
      label: file.label,
      path: typeof file.data?.['key'] === 'string' ? String(file.data['key']).replace(/^file:/, '') : null,
      reads,
      writes,
      lastAt,
      relatedLabels: [...related].slice(0, 5),
    })
  }

  // Most active first, then most recent.
  entries.sort((a, b) => b.writes + b.reads - (a.writes + a.reads) || b.lastAt - a.lastAt)
  return entries
}

// --- Session digest -------------------------------------------------------

export interface SessionDigest {
  /** Counts of what happened, all observed. */
  counts: {
    prompts: number
    turns: number
    requests: number
    tools: number
    tests: number
    changes: number
    errors: number
    decisions: number
  }
  /** Files written, most active first. */
  filesChanged: string[]
  /** Files read but not written. */
  filesRead: string[]
  /** Error labels, newest last. */
  errors: string[]
  /** Decision labels (routing and Guardian), newest last. */
  decisions: string[]
  /** External sources referenced. */
  sources: string[]
  /** First and last recorded activity. */
  span: { from: number; to: number } | null
}

/** Build a factual digest of the session from the graph. */
export function digest(graph: SessionGraph): SessionDigest {
  const count = (...kinds: NodeKind[]): number => graph.search({ kinds }).length

  const files = fileIndex(graph)
  const timeline = graph.timeline()

  return {
    counts: {
      prompts: count('prompt'),
      turns: count('task'),
      requests: count('request'),
      tools: count('tool'),
      tests: count('test'),
      changes: count('change'),
      errors: count('error'),
      decisions: count('decision'),
    },
    filesChanged: files.filter((f) => f.writes > 0).map((f) => f.label),
    filesRead: files.filter((f) => f.writes === 0 && f.reads > 0).map((f) => f.label),
    errors: graph.search({ kinds: ['error'] }).map((n) => n.label),
    decisions: graph.search({ kinds: ['decision'] }).map((n) => n.label),
    sources: graph.search({ kinds: ['url', 'document'] }).map((n) => n.label),
    span:
      timeline.length === 0
        ? null
        : { from: timeline[0]?.at ?? 0, to: timeline[timeline.length - 1]?.at ?? 0 },
  }
}

// --- Checkpoints ----------------------------------------------------------

export interface Checkpoint {
  version: 1
  label: string
  at: number
  /** The project this was taken in. */
  root: string
  /** The session's model at the time. */
  model: string
  digest: SessionDigest
  /** The files index, so recall can answer "what was I working on". */
  files: FileEntry[]
  /** Node count at the time, for context. */
  graphSize: number
}

/**
 * Build a checkpoint.
 *
 * Deliberately a *digest* and not the whole graph: a checkpoint is meant to be
 * read back by a person after compaction, and it is persisted, so it holds
 * counts and paths rather than prompt and answer text. The full graph is
 * available separately through `/nexus export`, which the user runs knowingly.
 */
export function checkpoint(
  graph: SessionGraph,
  args: { label: string; root: string; model: string; at: number },
): Checkpoint {
  return {
    version: 1,
    label: args.label.trim() === '' ? `checkpoint at ${new Date(args.at).toISOString()}` : args.label.trim(),
    at: args.at,
    root: args.root,
    model: args.model,
    digest: digest(graph),
    files: fileIndex(graph),
    graphSize: graph.size,
  }
}

/** Validate a stored value as a list of checkpoints, dropping anything odd. */
export function parseCheckpoints(stored: unknown): Checkpoint[] {
  if (!Array.isArray(stored)) return []
  const out: Checkpoint[] = []
  for (const entry of stored) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (record['version'] !== 1) continue
    if (typeof record['label'] !== 'string' || typeof record['at'] !== 'number') continue
    out.push(entry as Checkpoint)
  }
  return out
}

/** Keep a bounded history, newest last. */
export function addCheckpoint(existing: readonly Checkpoint[], next: Checkpoint, max = 20): Checkpoint[] {
  const all = [...existing, next]
  return all.length <= max ? all : all.slice(all.length - max)
}

// --- Rendering ------------------------------------------------------------

function when(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, 19)
}

/** `/nexus context` — health, digest and the file index. */
export function renderContext(args: {
  health: ContextHealth
  digest: SessionDigest
  files: readonly FileEntry[]
  checkpoints: readonly Checkpoint[]
}): string {
  const lines: string[] = ['NEXUS context navigator', '']

  lines.push('  context health')
  lines.push(`    status        ${args.health.status}`)
  lines.push(`    ${args.health.message}`)
  if (args.health.advice !== null) lines.push(`    → ${args.health.advice}`)

  const c = args.digest.counts
  lines.push('')
  lines.push('  this session, as observed')
  lines.push(`    prompts       ${c.prompts}`)
  lines.push(`    turns         ${c.turns}`)
  lines.push(`    requests      ${c.requests}`)
  lines.push(`    tool calls    ${c.tools}`)
  lines.push(`    test runs     ${c.tests}`)
  lines.push(`    changes       ${c.changes}`)
  lines.push(`    errors        ${c.errors}`)

  if (args.files.length > 0) {
    lines.push('')
    lines.push('  files, most active first')
    for (const file of args.files.slice(0, 10)) {
      lines.push(`    ${file.label}`)
      lines.push(`      ${file.reads} read(s), ${file.writes} write(s), last ${when(file.lastAt)}`)
      if (file.relatedLabels.length > 0) {
        lines.push(`      ~ touched in the same turn as: ${file.relatedLabels.join(', ')}`)
      }
    }
    lines.push('')
    lines.push('    ~ marks co-occurrence, which is an inference. NEXUS does not parse')
    lines.push('      imports, so this is not a dependency relationship.')
  }

  if (args.digest.errors.length > 0) {
    lines.push('')
    lines.push('  errors')
    for (const error of args.digest.errors.slice(-5)) lines.push(`    ${error}`)
  }

  lines.push('')
  if (args.checkpoints.length === 0) {
    lines.push('  no checkpoints saved. /nexus checkpoint [label] saves one.')
  } else {
    lines.push(`  checkpoints (${args.checkpoints.length})`)
    for (const point of args.checkpoints.slice(-5)) {
      lines.push(`    ${when(point.at)}  ${point.label}`)
      lines.push(`      ${point.digest.counts.changes} change(s), ${point.digest.filesChanged.length} file(s)`)
    }
    lines.push('')
    lines.push('  /nexus recall  reads the most recent checkpoint back.')
  }

  lines.push('')
  lines.push('  NEXUS never adds this to a prompt by itself. Injecting a summary on')
  lines.push('  every turn would change the prompt prefix and forfeit the prompt')
  lines.push('  cache, which costs more than it saves.')

  return lines.join('\n')
}

/** `/nexus recall` — read a checkpoint back. */
export function renderRecall(point: Checkpoint | null): string {
  if (point === null) {
    return 'NEXUS: no checkpoint saved. Run /nexus checkpoint [label] to save one.'
  }

  const lines: string[] = [`NEXUS recall — ${point.label}`, '']
  lines.push(`  saved         ${when(point.at)}`)
  lines.push(`  project       ${point.root === '' ? '(unknown)' : point.root}`)
  lines.push(`  model         ${point.model === '' ? '(unknown)' : point.model}`)
  lines.push(`  graph size    ${point.graphSize} node(s) at the time`)

  const c = point.digest.counts
  lines.push('')
  lines.push(`  ${c.prompts} prompt(s), ${c.turns} turn(s), ${c.changes} change(s), ${c.errors} error(s)`)

  if (point.digest.filesChanged.length > 0) {
    lines.push('')
    lines.push('  files changed')
    for (const file of point.digest.filesChanged) lines.push(`    ${file}`)
  }

  if (point.digest.filesRead.length > 0) {
    lines.push('')
    lines.push('  files read only')
    for (const file of point.digest.filesRead.slice(0, 10)) lines.push(`    ${file}`)
  }

  if (point.digest.errors.length > 0) {
    lines.push('')
    lines.push('  errors at the time')
    for (const error of point.digest.errors.slice(-5)) lines.push(`    ${error}`)
  }

  if (point.digest.sources.length > 0) {
    lines.push('')
    lines.push('  external sources')
    for (const source of point.digest.sources) lines.push(`    ${source}`)
  }

  lines.push('')
  lines.push('  This is NEXUS\'s own record of the session, not the conversation.')
  lines.push('  Claude has not read it: paste anything you want Claude to know.')

  return lines.join('\n')
}

/** Nodes worth keeping visible after compaction, for a future feature. */
export function salientNodes(graph: SessionGraph, limit = 10): GraphNode[] {
  // Decisions, errors and changes are the things a person asks about after
  // losing the conversation; prompts and answers are recoverable from the
  // transcript itself.
  return graph
    .search({ kinds: ['decision', 'error', 'change'] })
    .slice(-limit)
}
