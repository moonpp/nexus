/**
 * The persistent event journal: NEXUS's session, written to disk for a reader
 * outside Claude Code.
 *
 * ## Why it is shaped like this
 *
 * Three facts about the mods filesystem API decided the whole design, and each
 * was read from the declarations rather than assumed:
 *
 *   - `$.fs.write(path, text)` takes **the whole new content**. There is no
 *     append. So a journal that is one growing file costs O(session) per turn,
 *     which is quadratic over a session.
 *   - There is **no remove**. The surface is read, write, list, exists, stat
 *     and ancestors. A mod cannot delete a file it wrote.
 *   - There is **no watch**. A reader polls or watches from outside.
 *
 * So: every file is written **once** and never rewritten. A turn appends to the
 * journal by creating a new small file. That makes writes proportional to the
 * turn, makes a half-written file impossible to mistake for a complete one,
 * removes any shared mutable state between concurrent sessions, and makes
 * crash recovery a matter of ignoring a trailing file that will not parse.
 *
 * Deletion is honest about the missing capability: `erase` overwrites each
 * segment's *contents* with a tombstone, which is a real privacy guarantee
 * (the text is gone), and the empty directory is left for the user to remove
 * with a command NEXUS prints but cannot run.
 *
 * ## What it must never do
 *
 * Record something that did not happen, or lose the distinction between what
 * an event stated and what NEXUS correlated. Every edge carries its
 * `provenance` and an inferred edge carries its `basis`, exactly as in memory.
 * A reader that reassembles these segments must end up with the same graph the
 * session had, or with an explicit statement of what is missing — never with a
 * plausible-looking graph that quietly filled a gap.
 */

import { redactDeep } from '../kernel/redact.ts'
import type { GraphEdge, GraphNode, GraphStats, Provenance } from './graph.ts'
import type { Correction, StructureHint } from './prompt-architect.ts'

/**
 * The on-disk format version.
 *
 * A reader that meets a version it does not know must say so and skip the
 * segment, not guess. Bump this for any change that an older reader would
 * misinterpret; additive optional fields do not need a bump.
 */
export const JOURNAL_SCHEMA_VERSION = 1

/** The only directory name component NEXUS appends to a configured base. */
export const JOURNAL_DIR_NAME = '.nexus/journal'

// --- segments -------------------------------------------------------------

/** Common to every segment, so a reader can triage one before trusting it. */
export interface SegmentHeader {
  schemaVersion: number
  kind: 'session' | 'turn' | 'end' | 'erased'
  /** Position in this session's sequence. 0 is the session segment. */
  index: number
  sessionId: string
  at: number
}

/** Written once, first, when the journal is enabled for a session. */
export interface SessionSegment extends SegmentHeader {
  kind: 'session'
  cwd: string
  projectRoot: string
  sessionModel: string
  surface: string | null
  /**
   * Which modules were on, and the few settings that change what the journal
   * contains. Deliberately not the whole settings object: a price table or a
   * directory path is not what a reader needs, and the fewer values that leave
   * memory the better.
   */
  modules: Record<string, boolean>
  capture: {
    storeContent: boolean
    redactSecrets: boolean
    perStep: boolean
    maxNodes: number
  }
}

/**
 * One completed turn.
 *
 * `graph` is the **delta**: nodes and edges minted during this turn. A reader
 * unions the deltas to rebuild the graph.
 */
export interface TurnSegment extends SegmentHeader {
  kind: 'turn'
  turnId: string
  /** True when this segment was written mid-turn by `perStep`. */
  partial: boolean
  prompt: JournalPrompt | null
  routing: JournalRouting[]
  usage: JournalUsage[]
  findings: JournalFinding[]
  graph: {
    nodes: GraphNode[]
    edges: GraphEdge[]
    /** The graph watermark this delta ends at. */
    sequence: number
    /**
     * Running totals of what the in-memory graph evicted to stay bounded.
     *
     * Non-zero means the journal is missing nodes that existed: the session
     * outgrew `workspace.maxNodes`. A reader must report this rather than
     * presenting the reconstruction as complete.
     */
    evictedNodes: number
    evictedEdges: number
  }
  /** Records that fell off a bounded buffer before this flush could read them. */
  dropped: { routing: number; usage: number; prompts: number; findings: number }
}

/** Written when the session ends cleanly. Its absence means it did not. */
export interface EndSegment extends SegmentHeader {
  kind: 'end'
  reason: string
  totals: { turns: number; segments: number; bytes: number }
  /** Why the journal stopped early, when it did. */
  stoppedBecause: string | null
}

/** What `erase` leaves in place of a segment, since it cannot delete the file. */
export interface ErasedSegment extends SegmentHeader {
  kind: 'erased'
  erasedAt: number
}

export type AnySegment = SessionSegment | TurnSegment | EndSegment | ErasedSegment

// --- the records, as the journal stores them ------------------------------

/**
 * A prompt the Architect looked at.
 *
 * `changed` is what it proposed and `applied` is what was submitted; they
 * differ whenever the user declined or no one could be asked. Keeping both is
 * the same discipline the router applies to requested-versus-actual.
 */
export interface JournalPrompt {
  at: number
  turnId: string | null
  changed: boolean
  applied: boolean
  notAppliedReason: string | null
  /**
   * The corrections. Their `before`/`after` are words from the prompt, so they
   * are reduced to rule names when `storeContent` is off.
   */
  corrections: (Correction | { rule: string })[]
  hints: StructureHint[]
  originalLength: number
  revisedLength: number
  skipped: string | null
}

/** One routing decision, with request and outcome kept apart. */
export interface JournalRouting {
  turnId: string
  stepIndex: number
  engineResolved: string
  requested: string | null
  actual: string | null
  tier: string
  action: string
  reason: string
  /** A prediction made before the request. Never an outcome. */
  expectation: string
  outcome: string
  at: number
}

/** Token usage as the API reported it, in the API's own field names. */
export interface JournalUsage {
  turnId: string
  stepIndex: number
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  at: number
}

/** A Guardian finding set, and what became of the call. */
export interface JournalFinding {
  tool: string
  findings: { rule: string; severity: string; message: string }[]
  outcome: string
  at: number
  /**
   * The turn that was open when the call happened.
   *
   * A **correlation**, not an observation: `tool.call` carries `agentId` but
   * no `turnId`, so this is NEXUS's attribution. Named to say so.
   */
  correlatedTurnId: string | null
}

// --- paths ----------------------------------------------------------------

/**
 * Make a session id safe to use as a single directory name.
 *
 * The id comes from `$.session.id()`, which answers something UUID-shaped —
 * but a value that reaches the filesystem is checked rather than trusted. Only
 * an unreserved set survives, `..` cannot be formed, and an id that reduces to
 * nothing falls back to a stable literal instead of an empty path component.
 */
export function safeSessionId(id: string): string {
  const cleaned = id
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, 80)
  return cleaned === '' || /^-*$/.test(cleaned) ? 'unknown-session' : cleaned
}

/**
 * Where this session's segments go.
 *
 * `generation` exists because `/nexus clear` resets the in-memory graph's id
 * counter to zero, so a node minted after a clear can carry an id already
 * written to disk. Unioning those segments would silently drop the newer node
 * as a duplicate. A clear therefore starts a new directory instead, and ids
 * stay unique within the stream a reader reassembles.
 */
export function sessionDirectory(base: string, sessionId: string, generation = 0): string {
  const dir = `${trimTrailingSlash(base)}/${safeSessionId(sessionId)}`
  return generation <= 0 ? dir : `${dir}-g${Math.trunc(generation)}`
}

/**
 * The base directory: the configured one, or `<project root>/.nexus/journal`.
 *
 * A configured path is used as given so an absolute path outside the project
 * works, which is the point of the setting.
 */
export function journalBase(configured: string, projectRoot: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return trimTrailingSlash(trimmed.replace(/\\/g, '/'))
  const root = trimTrailingSlash(projectRoot.replace(/\\/g, '/'))
  return root === '' ? JOURNAL_DIR_NAME : `${root}/${JOURNAL_DIR_NAME}`
}

/**
 * Whether a configured journal directory is usable, and whether it is wise.
 *
 * Two different questions, answered separately. `ok` is about whether it can
 * work at all: a relative path would resolve against whatever directory a
 * session happens to start in, which is the opposite of a fixed location.
 * `warning` is about whether it is a good idea — a journal inside a project is
 * a journal that can be committed, and prompt text in a repository is a
 * different kind of problem from a missing setting.
 */
export function checkJournalDirectory(
  configured: string,
  projectRoot: string,
): { ok: boolean; reason: string; warning: string | null } {
  const raw = configured.trim()
  if (raw === '') {
    return {
      ok: true,
      reason: '',
      warning: 'empty, so each session writes into its own project directory',
    }
  }

  const path = raw.replace(/\\/g, '/')
  // Absolute means a drive letter, a leading slash, or a UNC share.
  const absolute = /^[A-Za-z]:\//.test(path) || path.startsWith('/') || path.startsWith('//')
  if (!absolute) {
    return {
      ok: false,
      reason: 'the journal directory must be an absolute path, or empty to use the project',
      warning: null,
    }
  }

  const root = trimTrailingSlash(projectRoot.replace(/\\/g, '/'))
  const dir = trimTrailingSlash(path)
  const inProject =
    root !== '' && (dir.toLowerCase() === root.toLowerCase() || dir.toLowerCase().startsWith(`${root.toLowerCase()}/`))

  return {
    ok: true,
    reason: '',
    warning: inProject ? 'inside the project, so it can be committed unless .gitignore covers it' : null,
  }
}

function trimTrailingSlash(p: string): string {
  return p.replace(/[/\\]+$/, '')
}

/**
 * A nonce identifying one run of the journal writer.
 *
 * ## Why this exists: there is no atomic reservation
 *
 * `$.fs.write(path, text)` takes a path and text and nothing else — no
 * exclusive-create flag, no mode, no options argument at all — and the `$.fs`
 * surface has no `rename`, no `mkdir` and no lock. So a mod **cannot** claim a
 * path atomically. Every write is last-writer-wins.
 *
 * `nextFreeGeneration` therefore has an unavoidable race: two sessions that
 * list the directory at the same instant both see the same generation free,
 * and the second write silently destroys the first.
 *
 * Rather than pretend a lock exists, every filename carries this nonce, so two
 * runs can never produce the same path. The guarantee stops depending on
 * timing: it is a property of the names. The generation scan stays, because it
 * keeps a *sequentially* reused session id in its own tidy directory, but
 * correctness no longer rests on it winning the race.
 *
 * Not cryptographic, and it does not need to be: it defends against
 * coincidence, not against an attacker, and anything with write access to the
 * journal could overwrite it regardless.
 */
export function makeRunId(now: number = Date.now(), entropy: number = Math.random()): string {
  const time = Math.max(0, Math.trunc(now)).toString(36)
  // 6 base-36 characters of randomness alongside the millisecond.
  const noise = Math.floor(Math.abs(entropy) * 36 ** 6)
    .toString(36)
    .padStart(6, '0')
    .slice(-6)
  return `${time}${noise}`
}

/**
 * The first generation whose directory is not already taken.
 *
 * Observed on Claude Code 2.1.296: a session id can be **reused**. The same
 * id ran `session.start` twice, four minutes apart, in two different
 * processes. Had the journal directory been the same for both, the second run
 * would have started again at index 0 and overwritten the first run's
 * `00000-session.json` — destroying a record and breaking the invariant the
 * whole format rests on, that a segment file is written once and never
 * rewritten.
 *
 * So the directory is chosen by looking, not by assuming. `existing` is the
 * directory names already in the journal base; the first free generation at
 * or above `floor` wins. `floor` is what `/nexus clear` has bumped to, so the
 * two mechanisms compose instead of fighting.
 *
 * Returns `floor` when nothing is taken, which is the ordinary case, and -1
 * when no free generation could be found at all — the caller refuses to
 * journal rather than overwrite.
 */
export function nextFreeGeneration(existing: Iterable<string>, sessionId: string, floor = 0): number {
  const taken = new Set<string>()
  for (const name of existing) taken.add(name.toLowerCase())

  const safe = safeSessionId(sessionId).toLowerCase()
  for (let generation = Math.max(0, floor); generation < 10_000; generation += 1) {
    const candidate = generation === 0 ? safe : `${safe}-g${generation}`
    if (!taken.has(candidate)) return generation
  }
  return -1
}

/**
 * A segment's file name.
 *
 * Zero-padded so a plain lexical sort of a directory listing is also the
 * chronological order — the reader should not need to parse names to order
 * them, and a human listing the directory should see the sequence.
 */
export function segmentFileName(
  index: number,
  kind: AnySegment['kind'],
  turnId?: string,
  runId?: string,
): string {
  const n = String(Math.max(0, Math.trunc(index))).padStart(5, '0')
  // The run nonce last, so the zero-padded index still orders the directory
  // lexically and a human reading `ls` still sees the sequence.
  const run = runId === undefined || runId === '' ? '' : `-r${safeSessionId(runId)}`
  if (kind === 'session') return `${n}-session${run}.json`
  if (kind === 'end') return `${n}-end${run}.json`
  const suffix = turnId === undefined ? '' : `-${safeSessionId(turnId)}`
  return `${n}-turn${suffix}${run}.json`
}

/**
 * True when a name looks like one of ours, so the reader ignores strays.
 *
 * Accepts names with and without a run nonce: journals written before the
 * nonce existed must stay readable, which is the whole point of not rewriting
 * them.
 */
export function isSegmentFileName(name: string): boolean {
  return /^\d{5}-(session|end|turn(-[A-Za-z0-9_-]+)?)(-r[A-Za-z0-9_-]+)?\.json$/.test(name)
}

/** The run nonce in a segment file name, when it carries one. */
export function runIdOf(name: string): string | null {
  return /-r([A-Za-z0-9_-]+)\.json$/.exec(name)?.[1] ?? null
}

// --- building -------------------------------------------------------------

export interface CaptureOptions {
  storeContent: boolean
  redactSecrets: boolean
}

/**
 * Apply the capture rules to a value about to be persisted.
 *
 * Redaction runs over the whole payload rather than over selected fields. A
 * secret-shaped string can end up in a routing reason, a Guardian message or a
 * tool label, and a per-field allowlist is exactly the kind of thing that goes
 * stale when a new field is added.
 */
export function applyCapture<T>(value: T, options: CaptureOptions): { value: T; redactions: number } {
  if (!options.redactSecrets) return { value, redactions: 0 }
  const result = redactDeep(value)
  return { value: result.value, redactions: result.count }
}

/**
 * Reduce a prompt record to what may be persisted.
 *
 * With `storeContent` off, a correction keeps its rule and loses the words:
 * `before`/`after` are verbatim fragments of the prompt, and withholding the
 * payload while writing the words out would repeat a defect this project has
 * already fixed once in the graph's labels.
 */
export function journalPrompt(
  record: {
    at: number
    changed: boolean
    applied: boolean
    notAppliedReason?: string
    corrections: readonly Correction[]
    hints: readonly StructureHint[]
    originalLength: number
    revisedLength: number
    skipped?: string
    turnId?: string
  },
  options: CaptureOptions,
): JournalPrompt {
  return {
    at: record.at,
    turnId: record.turnId ?? null,
    changed: record.changed,
    applied: record.applied,
    notAppliedReason: record.notAppliedReason ?? null,
    corrections: options.storeContent
      ? record.corrections.map((c) => ({ rule: c.rule, before: c.before, after: c.after }))
      : record.corrections.map((c) => ({ rule: c.rule })),
    hints: record.hints.map((h) => ({ kind: h.kind, message: h.message })),
    originalLength: record.originalLength,
    revisedLength: record.revisedLength,
    skipped: record.skipped ?? null,
  }
}

/**
 * Serialise a segment.
 *
 * Pretty-printed on purpose: a journal is something a person may well open in
 * an editor to check what was recorded about them, and the few extra bytes buy
 * that. `JSON.stringify` drops `undefined`, so an absent optional field is
 * absent from the file rather than written as null.
 */
export function serialiseSegment(segment: AnySegment): string {
  return `${JSON.stringify(segment, null, 2)}\n`
}

/** The tombstone `erase` writes over a segment's contents. */
export function tombstone(sessionId: string, index: number, at: number): ErasedSegment {
  return { schemaVersion: JOURNAL_SCHEMA_VERSION, kind: 'erased', index, sessionId, at, erasedAt: at }
}

// --- reading --------------------------------------------------------------

export type ParseResult =
  | { ok: true; segment: AnySegment }
  | { ok: false; reason: string; recoverable: boolean }

/**
 * Parse one segment, refusing anything it cannot vouch for.
 *
 * `recoverable` separates "this file is not finished or not ours" — expected
 * after a crash, and not a problem — from "this file claims to be a segment
 * and is wrong", which a reader should report loudly.
 */
export function parseSegment(text: string): ParseResult {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: false, reason: 'empty file', recoverable: true }

  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    /*
     * A truncated trailing file is the normal shape of a crash: `$.fs.write`
     * was interrupted. It is recoverable because every earlier segment is a
     * separate, complete file.
     */
    return { ok: false, reason: 'not valid JSON (a write may have been interrupted)', recoverable: true }
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'not a JSON object', recoverable: false }
  }

  const o = raw as Record<string, unknown>
  const version = o['schemaVersion']
  if (typeof version !== 'number') {
    return { ok: false, reason: 'no schemaVersion', recoverable: false }
  }
  if (version > JOURNAL_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `schema version ${version} is newer than this reader understands (${JOURNAL_SCHEMA_VERSION})`,
      recoverable: false,
    }
  }

  const kind = o['kind']
  if (kind !== 'session' && kind !== 'turn' && kind !== 'end' && kind !== 'erased') {
    return { ok: false, reason: `unknown segment kind ${JSON.stringify(kind)}`, recoverable: false }
  }
  if (typeof o['index'] !== 'number' || typeof o['sessionId'] !== 'string') {
    return { ok: false, reason: 'missing index or sessionId', recoverable: false }
  }

  if (kind === 'turn') {
    const graph = o['graph']
    if (typeof graph !== 'object' || graph === null) {
      return { ok: false, reason: 'turn segment has no graph delta', recoverable: false }
    }
    const g = graph as Record<string, unknown>
    if (!Array.isArray(g['nodes']) || !Array.isArray(g['edges'])) {
      return { ok: false, reason: 'turn segment graph delta is malformed', recoverable: false }
    }
  }

  return { ok: true, segment: raw as AnySegment }
}

export interface Reconstruction {
  sessionId: string | null
  session: SessionSegment | null
  end: EndSegment | null
  nodes: GraphNode[]
  /** Edges whose endpoints are both present. */
  edges: GraphEdge[]
  /**
   * Edges referring to a node that is not in the journal.
   *
   * Kept and reported rather than dropped or repaired. A dangling edge is
   * evidence that the graph outgrew `maxNodes` mid-session; inventing the
   * missing node, or quietly discarding the edge, would both misrepresent it.
   */
  danglingEdges: GraphEdge[]
  turns: number
  observedEdges: number
  inferredEdges: number
  /** True only when nothing is known to be missing. */
  complete: boolean
  warnings: string[]
  /** Segments the reader refused, with the reason. */
  rejected: { name: string; reason: string }[]
}

/**
 * Rebuild the session from its segments.
 *
 * Takes already-parsed segments with their file names so a warning can name
 * the file. Order does not matter: segments are sorted by index here, because
 * a caller listing a directory should not have to get that right.
 *
 * The contract that matters: **this never invents anything.** A gap is a
 * warning and `complete: false`, not a guess.
 */
export function reconstruct(
  input: readonly { name: string; result: ParseResult }[],
): Reconstruction {
  const warnings: string[] = []
  const rejected: { name: string; reason: string }[] = []
  const good: { name: string; segment: AnySegment }[] = []

  for (const entry of input) {
    if (entry.result.ok) {
      good.push({ name: entry.name, segment: entry.result.segment })
      continue
    }
    rejected.push({ name: entry.name, reason: entry.result.reason })
  }

  good.sort((a, b) => a.segment.index - b.segment.index)

  let session: SessionSegment | null = null
  let end: EndSegment | null = null
  let turns = 0
  let erased = 0
  let evictedNodes = 0
  let evictedEdges = 0
  const droppedTotals = { routing: 0, usage: 0, prompts: 0, findings: 0 }

  const nodesById = new Map<string, GraphNode>()
  const allEdges: GraphEdge[] = []
  const seenEdgeIds = new Set<string>()
  const seenIndices = new Set<number>()

  for (const { name, segment } of good) {
    if (seenIndices.has(segment.index)) {
      warnings.push(`two segments claim index ${segment.index} (${name}); both were read`)
    }
    seenIndices.add(segment.index)

    if (segment.kind === 'session') {
      if (session !== null) warnings.push(`more than one session segment (${name})`)
      session = segment
      continue
    }
    if (segment.kind === 'end') {
      end = segment
      continue
    }
    if (segment.kind === 'erased') {
      erased += 1
      continue
    }

    turns += 1
    for (const node of segment.graph.nodes) {
      if (nodesById.has(node.id)) {
        warnings.push(`node ${node.id} appears in more than one segment; the first was kept`)
        continue
      }
      nodesById.set(node.id, node)
    }
    for (const edge of segment.graph.edges) {
      if (seenEdgeIds.has(edge.id)) {
        warnings.push(`edge ${edge.id} appears in more than one segment; the first was kept`)
        continue
      }
      seenEdgeIds.add(edge.id)
      allEdges.push(edge)
    }
    // Running totals, so the last turn segment carries the final figure.
    evictedNodes = Math.max(evictedNodes, segment.graph.evictedNodes)
    evictedEdges = Math.max(evictedEdges, segment.graph.evictedEdges)
    for (const key of ['routing', 'usage', 'prompts', 'findings'] as const) {
      const v = segment.dropped?.[key]
      if (typeof v === 'number') droppedTotals[key] = Math.max(droppedTotals[key], v)
    }
  }

  const edges: GraphEdge[] = []
  const danglingEdges: GraphEdge[] = []
  for (const edge of allEdges) {
    if (nodesById.has(edge.from) && nodesById.has(edge.to)) edges.push(edge)
    else danglingEdges.push(edge)
  }

  // --- what is known to be missing ---------------------------------------

  if (session === null) {
    warnings.push('no session segment: the journal may have been enabled mid-session')
  }
  if (end === null) {
    warnings.push('no end segment: the session did not finish cleanly, or is still running')
  }
  if (erased > 0) {
    warnings.push(`${erased} segment(s) were erased; their contents are gone`)
  }
  if (evictedNodes > 0 || evictedEdges > 0) {
    warnings.push(
      `the session evicted ${evictedNodes} node(s) and ${evictedEdges} edge(s) to stay within workspace.maxNodes, so this graph is a window on the session, not all of it`,
    )
  }
  if (danglingEdges.length > 0) {
    warnings.push(
      `${danglingEdges.length} edge(s) refer to a node that is not in the journal; they are reported separately rather than repaired`,
    )
  }
  for (const [key, n] of Object.entries(droppedTotals)) {
    if (n > 0) warnings.push(`${n} ${key} record(s) fell off a bounded buffer before being journalled`)
  }
  const indices = [...seenIndices].sort((a, b) => a - b)
  for (let i = 1; i < indices.length; i += 1) {
    const gap = indices[i]! - indices[i - 1]!
    if (gap > 1) warnings.push(`segment indices jump from ${indices[i - 1]} to ${indices[i]}`)
  }

  let observed = 0
  let inferred = 0
  for (const edge of edges) {
    if (edge.provenance === 'observed') observed += 1
    else inferred += 1
  }

  return {
    sessionId: session?.sessionId ?? good[0]?.segment.sessionId ?? null,
    session,
    end,
    nodes: [...nodesById.values()],
    edges,
    danglingEdges,
    turns,
    observedEdges: observed,
    inferredEdges: inferred,
    complete:
      session !== null &&
      end !== null &&
      erased === 0 &&
      rejected.length === 0 &&
      danglingEdges.length === 0 &&
      evictedNodes === 0 &&
      evictedEdges === 0 &&
      warnings.length === 0,
    warnings,
    rejected,
  }
}

/** Counts a reader can print, derived only from what the journal contained. */
export function reconstructionStats(r: Reconstruction): Pick<
  GraphStats,
  'nodes' | 'edges' | 'observedEdges' | 'inferredEdges'
> & { byKind: Record<string, number>; inferredWithoutBasis: number } {
  const byKind: Record<string, number> = {}
  for (const node of r.nodes) byKind[node.kind] = (byKind[node.kind] ?? 0) + 1

  /*
   * An inferred edge with no basis would be a correlation presented as a bare
   * fact. Counted so a reader can refuse to draw it, rather than drawing it
   * like any other edge.
   */
  let withoutBasis = 0
  for (const edge of r.edges) {
    if (edge.provenance === 'inferred' && String(edge.basis ?? '').trim() === '') withoutBasis += 1
  }

  return {
    nodes: r.nodes.length,
    edges: r.edges.length,
    observedEdges: r.observedEdges,
    inferredEdges: r.inferredEdges,
    byKind,
    inferredWithoutBasis: withoutBasis,
  }
}

// --- retention ------------------------------------------------------------

export interface JournalEntry {
  name: string
  size: number
  /**
   * Last modification, or null when this build's listing does not report one.
   *
   * A genuine difference between versions, found by the compiler rather than
   * guessed: `FsEntry` carries `mtimeMs` in the declarations Claude Code
   * 2.1.296 generates, and does **not** in Anthropic's published 2.1.277 file
   * (`{ name, kind, size, isLink }`). NEXUS normalises rather than picking a
   * side, as it already does for `$.model.complete` and `$.ui.open` — a mod
   * that compiles against one build and silently misbehaves on another is the
   * failure this project keeps choosing to avoid.
   */
  mtimeMs: number | null
}

export interface RetentionReport {
  total: number
  totalBytes: number
  stale: string[]
  staleBytes: number
  keptBytes: number
  /**
   * Segments whose age is unknown, because the listing carried no timestamp.
   *
   * Never counted as stale. Treating "I don't know when this was written" as
   * "this is old enough to erase" is exactly the sort of inference that would
   * destroy a record the user wanted.
   */
  unknownAge: string[]
  unknownAgeBytes: number
}

/**
 * Read a modification time from a directory entry, whatever the build.
 *
 * Returns null rather than 0 when absent: 0 is a real epoch timestamp and
 * would make every segment infinitely stale.
 */
export function entryMtime(entry: unknown): number | null {
  if (typeof entry !== 'object' || entry === null) return null
  const value = (entry as Record<string, unknown>)['mtimeMs']
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return value
}

/**
 * Which segments are past the retention window.
 *
 * A report, not an action: NEXUS has no way to delete them. `retentionDays: 0`
 * means everything is immediately stale, which is how a user says "keep
 * nothing" with a setting NEXUS can honour only by reporting and erasing.
 */
export function retentionReport(
  entries: readonly JournalEntry[],
  nowMs: number,
  retentionDays: number,
): RetentionReport {
  const cutoff = nowMs - Math.max(0, retentionDays) * 24 * 60 * 60 * 1000
  const stale: string[] = []
  const unknownAge: string[] = []
  let staleBytes = 0
  let keptBytes = 0
  let totalBytes = 0
  let unknownAgeBytes = 0

  for (const entry of entries) {
    totalBytes += entry.size
    if (entry.mtimeMs === null) {
      unknownAge.push(entry.name)
      unknownAgeBytes += entry.size
      continue
    }
    // `<=` so retentionDays: 0 makes everything stale, including a file
    // written this instant.
    if (entry.mtimeMs <= cutoff) {
      stale.push(entry.name)
      staleBytes += entry.size
    } else {
      keptBytes += entry.size
    }
  }

  return {
    total: entries.length,
    totalBytes,
    stale,
    staleBytes,
    keptBytes,
    unknownAge,
    unknownAgeBytes,
  }
}

/** Human bytes, for the status lines. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return 'unknown'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

// --- the write budget -----------------------------------------------------

export interface BudgetState {
  bytesWritten: number
  maxSessionBytes: number
}

/**
 * Whether one more segment of `size` bytes may be written.
 *
 * Checked before the write, so the ceiling is never exceeded rather than
 * noticed afterwards. A segment larger than the whole budget is refused with a
 * reason that says so instead of looping.
 */
export function mayWrite(state: BudgetState, size: number): { ok: boolean; reason: string } {
  if (state.maxSessionBytes <= 0) {
    return { ok: false, reason: 'journal.maxSessionBytes is not a usable ceiling' }
  }
  if (size > state.maxSessionBytes) {
    return {
      ok: false,
      reason: `a single segment of ${formatBytes(size)} exceeds the whole ${formatBytes(state.maxSessionBytes)} session budget`,
    }
  }
  if (state.bytesWritten + size > state.maxSessionBytes) {
    return {
      ok: false,
      reason: `the ${formatBytes(state.maxSessionBytes)} session budget is spent (${formatBytes(state.bytesWritten)} written)`,
    }
  }
  return { ok: true, reason: '' }
}

/** How many records a ring has produced in total, including evicted ones. */
export function ringTotal(ring: { size: number; dropped: number }): number {
  return ring.size + ring.dropped
}

/**
 * The records a ring produced since `previousTotal`.
 *
 * Returns what survives plus how many were lost. If more were pushed than the
 * ring can hold, the earliest are simply gone — reported rather than silently
 * missing from the segment.
 */
export function sliceSince<T>(
  ring: { all(): readonly T[]; size: number; dropped: number },
  previousTotal: number,
): { items: T[]; lost: number } {
  const total = ringTotal(ring)
  const produced = Math.max(0, total - previousTotal)
  const available = Math.min(produced, ring.size)
  const items = produced === 0 ? [] : [...ring.all()].slice(ring.size - available)
  return { items, lost: produced - available }
}

/** Provenance counts over a delta, for a one-line log. */
export function summariseDelta(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): string {
  let observed = 0
  let inferred = 0
  for (const edge of edges) {
    const p: Provenance = edge.provenance
    if (p === 'observed') observed += 1
    else inferred += 1
  }
  return `${nodes.length} node(s), ${edges.length} edge(s) (${observed} observed, ${inferred} inferred)`
}
