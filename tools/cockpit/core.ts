/**
 * The cockpit's core: authentication, path resolution, limits, and the view
 * model the browser renders.
 *
 * Everything security-relevant lives here rather than in `server.ts`, and
 * takes its filesystem as an argument, so each rule can be tested without
 * opening a port. The server is then a thin shell: parse a request, call one
 * of these, serialise the answer.
 *
 * ## What this process is, and is not
 *
 * It is a **reader**. It has no connection to Claude Code, cannot start a
 * turn, cannot change a setting, and never writes to the journal. The only
 * thing it does is turn files the mod already wrote into JSON for a page
 * served on the loopback interface.
 *
 * It is **not** a live view of a model talking. The journal is written when a
 * turn completes, so the finest granularity available is one turn. Everything
 * here says so, because "streaming" invites exactly the wrong expectation.
 */

import { timingSafeEqual, randomBytes } from 'node:crypto'
import { isAbsolute, resolve, sep } from 'node:path'

import {
  isSegmentFileName,
  parseSegment,
  reconstruct,
  reconstructionStats,
  type AnySegment,
  type ParseResult,
  type Reconstruction,
  type TurnSegment,
} from '../../plugins/nexus/src/modules/journal.ts'
import type { GraphEdge, GraphNode } from '../../plugins/nexus/src/modules/graph.ts'

// --- authentication -------------------------------------------------------

/**
 * A per-run bearer token.
 *
 * 32 bytes from the platform CSPRNG. Not derived from the port, the path, the
 * time or anything else guessable: a token that another local process can
 * predict is not a token.
 */
export function makeToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Compare two tokens without leaking their contents through timing.
 *
 * `timingSafeEqual` throws on a length mismatch, which would itself be a
 * signal, so the lengths are checked first and a mismatch returns false before
 * the comparison — the length of a 64-character hex token is not a secret, but
 * the bytes are.
 */
export function tokensMatch(presented: string, expected: string): boolean {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** The cookie the page holds after it has presented the token once. */
export const SESSION_COOKIE = 'nexus_cockpit'

/**
 * The cookie name for one cockpit, which includes its port.
 *
 * Cookies are scoped by host and **not** by port, so two cockpits on
 * 127.0.0.1 would share one cookie: signing into the second silently signs
 * you out of the first, which is exactly what happened the first time two
 * were run side by side. Naming the cookie after the port makes concurrent
 * cockpits independent.
 */
export function cookieNameFor(port: number): string {
  return `${SESSION_COOKIE}_${Math.trunc(port)}`
}

/**
 * The `Set-Cookie` value for an authenticated page.
 *
 * `HttpOnly` so page scripts cannot read it — which also keeps the token out
 * of anything a script could copy into storage or send onward. `SameSite=Strict`
 * so another site cannot make an authenticated request on the user's behalf.
 * No `Expires`, so it dies with the browser session. Not `Secure`, because
 * this is plain HTTP on loopback and `Secure` would stop the cookie working
 * at all.
 */
export function sessionCookie(token: string, port = 0): string {
  return `${cookieNameFor(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`
}

/** Read one cookie out of a `Cookie` header without trusting its shape. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (typeof header !== 'string' || header === '') return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    return part.slice(eq + 1).trim()
  }
  return null
}

/**
 * Whether a request is authenticated.
 *
 * Two ways in, both equivalent: the cookie set after the token was presented,
 * or an `Authorization: Bearer` header for a command-line client. Deliberately
 * **not** a query parameter — a token in a URL ends up in shell history, in
 * the browser's address bar, in a `Referer` header and in any log that records
 * paths.
 */
export function isAuthorised(
  headers: { cookie?: string | undefined; authorization?: string | undefined },
  expected: string,
  port = 0,
): boolean {
  const cookie = readCookie(headers.cookie, cookieNameFor(port))
  if (cookie !== null && tokensMatch(cookie, expected)) return true

  const auth = headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return tokensMatch(auth.slice('Bearer '.length).trim(), expected)
  }
  return false
}

// --- limits ---------------------------------------------------------------

/**
 * Ceilings, so a malformed or hostile journal cannot exhaust this process.
 *
 * The journal is written by a mod on the same machine, so this is not a
 * hostile-input boundary in the usual sense — but the cockpit will happily be
 * pointed at any directory, and a reader that falls over on a 2 GB file is a
 * reader that cannot be trusted to report what it found.
 */
export interface Limits {
  /** Largest single segment file read. */
  maxSegmentBytes: number
  /** Largest total read for one session. */
  maxSessionBytes: number
  /** Most segment files read for one session. */
  maxSegments: number
  /** Most session directories listed. */
  maxSessions: number
}

export const DEFAULT_LIMITS: Limits = {
  maxSegmentBytes: 8 * 1024 * 1024,
  maxSessionBytes: 64 * 1024 * 1024,
  maxSegments: 5000,
  maxSessions: 500,
}

// --- paths ----------------------------------------------------------------

/**
 * A session id as it may appear in a request.
 *
 * The journal names a directory after Claude Code's session id, optionally
 * with a `-gN` generation suffix. Nothing else is accepted: no dots, no
 * separators, no empty string. `..` cannot be spelled, and neither can an
 * absolute path.
 */
const SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/

export type PathVerdict =
  | { ok: true; dir: string }
  | { ok: false; reason: string; status: 400 | 404 }

/**
 * The minimal filesystem this module needs, so tests can supply their own.
 */
export interface Fs {
  readdirSync(path: string, options: { withFileTypes: true }): { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }[]
  lstatSync(path: string): { size: number; isFile(): boolean; isSymbolicLink(): boolean; mtimeMs: number }
  realpathSync(path: string): string
  readFileSync(path: string, encoding: 'utf8'): string
  existsSync(path: string): boolean
}

/**
 * Resolve a requested session id to a directory inside the journal root.
 *
 * Four separate checks, because any one of them alone has a known bypass:
 *
 *   1. the id must match `SESSION_ID` — stops `..`, separators and absolutes
 *   2. the resolved path must sit under the resolved root — stops anything the
 *      pattern missed
 *   3. the *real* path (symlinks followed) must also sit under the *real* root
 *      — stops a symlink inside the journal pointing out of it
 *   4. the directory itself must not be a symlink
 *
 * Check 3 is the one that matters: without it, `ln -s /etc journal/evil` turns
 * a path-prefix check into a full filesystem read.
 */
export function resolveSessionDir(fs: Fs, root: string, id: unknown): PathVerdict {
  if (typeof id !== 'string' || !SESSION_ID.test(id)) {
    return { ok: false, reason: 'not a session id', status: 400 }
  }

  const rootAbs = resolve(root)
  const dirAbs = resolve(rootAbs, id)
  if (!isWithin(rootAbs, dirAbs)) {
    return { ok: false, reason: 'outside the journal root', status: 400 }
  }

  if (!fs.existsSync(dirAbs)) {
    return { ok: false, reason: 'no such session', status: 404 }
  }

  let lst
  try {
    lst = fs.lstatSync(dirAbs)
  } catch {
    return { ok: false, reason: 'no such session', status: 404 }
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, reason: 'session path is a symbolic link', status: 400 }
  }

  // Follow symlinks on both sides before comparing: a root that is itself
  // reached through a link must not make every child look foreign.
  let realRoot: string
  let realDir: string
  try {
    realRoot = fs.realpathSync(rootAbs)
    realDir = fs.realpathSync(dirAbs)
  } catch {
    return { ok: false, reason: 'no such session', status: 404 }
  }
  if (!isWithin(realRoot, realDir)) {
    return { ok: false, reason: 'session path leaves the journal root', status: 400 }
  }

  return { ok: true, dir: dirAbs }
}

/** True when `child` is `parent` or sits beneath it. */
export function isWithin(parent: string, child: string): boolean {
  const p = resolve(parent)
  const c = resolve(child)
  if (p === c) return true
  // The separator matters: `/a/bc` must not count as inside `/a/b`.
  return c.startsWith(p.endsWith(sep) ? p : p + sep)
}

/** Reject a root that is not an absolute path, before anything else happens. */
export function checkRoot(root: string): { ok: true; root: string } | { ok: false; reason: string } {
  if (typeof root !== 'string' || root.trim() === '') {
    return { ok: false, reason: 'no journal directory given' }
  }
  const abs = resolve(root)
  if (!isAbsolute(abs)) return { ok: false, reason: 'journal directory must be absolute' }
  return { ok: true, root: abs }
}

// --- reading --------------------------------------------------------------

export interface ScanProblem {
  name: string
  reason: string
}

export interface SessionScan {
  id: string
  dir: string
  /** Parsed segments, in the order the reader should see them. */
  parsed: { name: string; result: ParseResult }[]
  /** Bytes actually read. */
  bytes: number
  /** Files refused before parsing: too large, a symlink, unreadable. */
  skipped: ScanProblem[]
  /** Newest modification time seen, for ordering sessions. */
  newestMs: number
}

/**
 * Read one session directory.
 *
 * Refuses a file rather than reading it when it is a symlink, when it is
 * larger than the per-segment ceiling, or when the session's total would pass
 * the session ceiling. A refusal is **reported**, never silent: a session that
 * looks small because half of it was skipped would be worse than an error.
 */
export function scanSession(fs: Fs, dir: string, id: string, limits: Limits = DEFAULT_LIMITS): SessionScan {
  const scan: SessionScan = { id, dir, parsed: [], bytes: 0, skipped: [], newestMs: 0 }

  let entries: ReturnType<Fs['readdirSync']>
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    scan.skipped.push({ name: '.', reason: `directory could not be read: ${messageOf(error)}` })
    return scan
  }

  const names = entries
    .filter((e) => isSegmentFileName(e.name))
    .map((e) => e.name)
    .sort()

  let considered = 0
  for (const name of names) {
    if (considered >= limits.maxSegments) {
      scan.skipped.push({ name, reason: `more than ${limits.maxSegments} segments; the rest were not read` })
      break
    }
    considered += 1

    const path = `${dir}${sep}${name}`
    let st
    try {
      st = fs.lstatSync(path)
    } catch (error) {
      scan.skipped.push({ name, reason: `could not be inspected: ${messageOf(error)}` })
      continue
    }

    // A segment is a plain file written by the mod. Anything else is refused
    // rather than followed.
    if (st.isSymbolicLink() || !st.isFile()) {
      scan.skipped.push({ name, reason: 'not a regular file' })
      continue
    }
    if (st.size > limits.maxSegmentBytes) {
      scan.skipped.push({ name, reason: `larger than the ${limits.maxSegmentBytes}-byte segment limit` })
      continue
    }
    if (scan.bytes + st.size > limits.maxSessionBytes) {
      scan.skipped.push({ name, reason: `would pass the ${limits.maxSessionBytes}-byte session limit` })
      continue
    }

    let text: string
    try {
      text = fs.readFileSync(path, 'utf8')
    } catch (error) {
      scan.skipped.push({ name, reason: `could not be read: ${messageOf(error)}` })
      continue
    }

    scan.bytes += st.size
    if (st.mtimeMs > scan.newestMs) scan.newestMs = st.mtimeMs
    scan.parsed.push({ name, result: parseSegment(text) })
  }

  return scan
}

/**
 * Session directories under the journal root.
 *
 * Every candidate goes through `resolveSessionDir`, the same check an incoming
 * request gets. That is deliberate rather than redundant: an earlier version
 * trusted `readdirSync`'s directory entry to say whether something was a
 * symlink, and on Windows a directory symlink was reported as an ordinary
 * directory — so a link planted in the journal root was listed as a session.
 *
 * Nothing was leaked by that, because opening a session always went through
 * `resolveSessionDir` and was refused. But a listing that shows something the
 * viewer then cannot open is a bug, and a security rule that depends on how a
 * platform fills in a struct is not a rule. Resolving each entry properly
 * costs one `realpath` per directory and does not care what the dirent said.
 */
export function listSessionIds(fs: Fs, root: string, limits: Limits = DEFAULT_LIMITS): { ids: string[]; skipped: ScanProblem[] } {
  const ids: string[] = []
  const skipped: ScanProblem[] = []

  let entries: ReturnType<Fs['readdirSync']>
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return { ids, skipped: [{ name: '.', reason: `journal root could not be read: ${messageOf(error)}` }] }
  }

  for (const entry of entries) {
    if (ids.length >= limits.maxSessions) {
      skipped.push({ name: entry.name, reason: `more than ${limits.maxSessions} sessions; the rest were not listed` })
      break
    }
    // A plain file is not a session and is not worth a complaint.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

    if (!SESSION_ID.test(entry.name)) {
      skipped.push({ name: entry.name, reason: 'not a session id' })
      continue
    }

    const verdict = resolveSessionDir(fs, root, entry.name)
    if (!verdict.ok) {
      skipped.push({ name: entry.name, reason: verdict.reason })
      continue
    }
    ids.push(entry.name)
  }

  return { ids, skipped }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// --- the view model -------------------------------------------------------

export type SessionStatus = 'ended' | 'cut-off' | 'erased' | 'unreadable'

export interface ModelLine {
  turnId: string
  stepIndex: number
  /** What the engine resolved before NEXUS looked. */
  engineResolved: string
  /** What NEXUS asked for, or null when it kept the engine's choice. */
  requested: string | null
  /** What actually answered, from the step's own usage. Null when unreported. */
  actual: string | null
  tier: string
  action: string
  outcome: string
  reason: string
  at: number
}

export interface UsageLine {
  model: string
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface EventLine {
  id: string
  kind: string
  label: string
  at: number
  turnId: string | null
}

export interface ToolLine {
  name: string
  calls: number
}

export interface FileLine {
  label: string
  /** How many edges point at this file node. */
  references: number
}

export interface SessionSummary {
  id: string
  status: SessionStatus
  /** True only when nothing is known to be missing. */
  complete: boolean
  startedAt: number | null
  endedAt: number | null
  endReason: string | null
  sessionModel: string | null
  projectRoot: string | null
  surface: string | null
  capture: { storeContent: boolean; redactSecrets: boolean; maxNodes: number } | null
  modules: string[]
  turns: number
  counts: {
    nodes: number
    edges: number
    observedEdges: number
    inferredEdges: number
    danglingEdges: number
    inferredWithoutBasis: number
  }
  nodesByKind: Record<string, number>
  bytes: number
  segmentFiles: number
  /** Everything the reader could not vouch for. */
  problems: {
    warnings: string[]
    rejected: ScanProblem[]
    skipped: ScanProblem[]
  }
}

export interface SessionDetail extends SessionSummary {
  latestEvents: EventLine[]
  files: FileLine[]
  tools: ToolLine[]
  models: ModelLine[]
  usage: UsageLine[]
  usageTotals: UsageLine
  inferredEdges: { from: string; to: string; fromKind: string; toKind: string; kind: string; basis: string }[]
}

/** Status from what the journal does and does not contain. */
export function statusOf(scan: SessionScan, r: Reconstruction): SessionStatus {
  const anyGood = scan.parsed.some((p) => p.result.ok)
  if (!anyGood) return 'unreadable'
  if (r.warnings.some((w) => w.includes('were erased'))) return 'erased'
  return r.end === null ? 'cut-off' : 'ended'
}

/** The turn segments among a scan's parsed results. */
function turnSegments(scan: SessionScan): TurnSegment[] {
  const turns: TurnSegment[] = []
  for (const entry of scan.parsed) {
    if (!entry.result.ok) continue
    const segment: AnySegment = entry.result.segment
    if (segment.kind === 'turn') turns.push(segment)
  }
  return turns
}

/** A one-screen summary of a session, for the list. */
export function summarise(scan: SessionScan): SessionSummary {
  const r = reconstruct(scan.parsed)
  const stats = reconstructionStats(r)

  return {
    id: scan.id,
    status: statusOf(scan, r),
    complete: r.complete,
    startedAt: r.session?.at ?? null,
    endedAt: r.end?.at ?? null,
    endReason: r.end?.reason ?? null,
    sessionModel: r.session?.sessionModel ?? null,
    projectRoot: r.session?.projectRoot ?? null,
    surface: r.session?.surface ?? null,
    capture:
      r.session === null
        ? null
        : {
            storeContent: r.session.capture.storeContent,
            redactSecrets: r.session.capture.redactSecrets,
            maxNodes: r.session.capture.maxNodes,
          },
    modules:
      r.session === null
        ? []
        : Object.entries(r.session.modules)
            .filter(([, on]) => on === true)
            .map(([name]) => name),
    turns: r.turns,
    counts: {
      nodes: stats.nodes,
      edges: stats.edges,
      observedEdges: stats.observedEdges,
      inferredEdges: stats.inferredEdges,
      danglingEdges: r.danglingEdges.length,
      inferredWithoutBasis: stats.inferredWithoutBasis,
    },
    nodesByKind: stats.byKind,
    bytes: scan.bytes,
    segmentFiles: scan.parsed.length,
    problems: {
      warnings: r.warnings,
      rejected: r.rejected,
      skipped: scan.skipped,
    },
  }
}

/**
 * Everything the explorer shows for one session.
 *
 * Derived only from the journal. Where the journal does not say, this reports
 * null or an empty list rather than a plausible value — the whole point of
 * Phase 1's reconstruction contract is that a reader can tell the difference,
 * and a view model that papers over a gap throws that away at the last step.
 */
export function detail(scan: SessionScan, eventLimit = 40): SessionDetail {
  const r = reconstruct(scan.parsed)
  const base = summarise(scan)
  const byId = new Map(r.nodes.map((n) => [n.id, n]))

  // --- latest events: the newest nodes, newest first --------------------
  const latestEvents: EventLine[] = [...r.nodes]
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
    .slice(0, eventLimit)
    .map((n) => ({
      id: n.id,
      kind: n.kind,
      label: n.label,
      at: n.at,
      turnId: n.turnId ?? null,
    }))

  // --- files, with how many relationships point at them -----------------
  const references = new Map<string, number>()
  for (const edge of r.edges) {
    references.set(edge.to, (references.get(edge.to) ?? 0) + 1)
  }
  const files: FileLine[] = r.nodes
    .filter((n) => n.kind === 'file')
    .map((n) => ({ label: n.label, references: references.get(n.id) ?? 0 }))
    .sort((a, b) => b.references - a.references || a.label.localeCompare(b.label))

  // --- tools, grouped by the command or tool name -----------------------
  const toolCounts = new Map<string, number>()
  for (const node of r.nodes) {
    if (node.kind !== 'tool') continue
    toolCounts.set(node.label, (toolCounts.get(node.label) ?? 0) + 1)
  }
  const tools: ToolLine[] = [...toolCounts.entries()]
    .map(([name, calls]) => ({ name, calls }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))

  // --- models and usage, straight from the turn segments ----------------
  const models: ModelLine[] = []
  const usageByModel = new Map<string, UsageLine>()
  const totals: UsageLine = { model: 'all', requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

  for (const turn of turnSegments(scan)) {
    for (const d of turn.routing ?? []) {
      models.push({
        turnId: d.turnId,
        stepIndex: d.stepIndex,
        engineResolved: d.engineResolved,
        requested: d.requested,
        actual: d.actual,
        tier: d.tier,
        action: d.action,
        outcome: d.outcome,
        reason: d.reason,
        at: d.at,
      })
    }
    for (const u of turn.usage ?? []) {
      const line =
        usageByModel.get(u.model) ??
        { model: u.model, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      line.requests += 1
      line.input += u.input_tokens
      line.output += u.output_tokens
      line.cacheRead += u.cache_read_input_tokens
      line.cacheWrite += u.cache_creation_input_tokens
      usageByModel.set(u.model, line)

      totals.requests += 1
      totals.input += u.input_tokens
      totals.output += u.output_tokens
      totals.cacheRead += u.cache_read_input_tokens
      totals.cacheWrite += u.cache_creation_input_tokens
    }
  }
  models.sort((a, b) => a.at - b.at)

  // --- inferred edges, each with the basis it must carry ----------------
  const inferredEdges = r.edges
    .filter((e) => e.provenance === 'inferred')
    .map((e) => ({
      from: e.from,
      to: e.to,
      fromKind: byId.get(e.from)?.kind ?? 'unknown',
      toKind: byId.get(e.to)?.kind ?? 'unknown',
      kind: e.kind,
      basis: e.basis,
    }))

  return {
    ...base,
    latestEvents,
    files,
    tools,
    models,
    usage: [...usageByModel.values()].sort((a, b) => b.output - a.output),
    usageTotals: totals,
    inferredEdges,
  }
}

export interface GraphPayload {
  sessionId: string | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  /** Edges whose endpoints are absent, reported rather than drawn or dropped. */
  danglingEdges: GraphEdge[]
  /** Turn boundaries, for the timeline and replay. */
  turns: { turnId: string; index: number; at: number; nodeIds: string[]; edgeIds: string[] }[]
  complete: boolean
  warnings: string[]
  rejected: ScanProblem[]
}

/**
 * The graph, plus the per-turn deltas replay needs.
 *
 * Replay is exact rather than interpolated **because** the journal stores a
 * delta per turn: each stop is the set of nodes and edges that turn actually
 * recorded. Nothing between two stops is invented, and a turn whose segment
 * was refused contributes no stop at all rather than a guessed one.
 */
export function graphOf(scan: SessionScan): GraphPayload {
  const r = reconstruct(scan.parsed)

  const turns: GraphPayload['turns'] = []
  for (const entry of scan.parsed) {
    if (!entry.result.ok) continue
    const segment = entry.result.segment
    if (segment.kind !== 'turn') continue
    turns.push({
      turnId: segment.turnId,
      index: segment.index,
      at: segment.at,
      nodeIds: segment.graph.nodes.map((n) => n.id),
      edgeIds: segment.graph.edges.map((e) => e.id),
    })
  }
  turns.sort((a, b) => a.index - b.index)

  return {
    sessionId: r.sessionId,
    nodes: r.nodes,
    edges: r.edges,
    danglingEdges: r.danglingEdges,
    turns,
    complete: r.complete,
    warnings: r.warnings,
    rejected: r.rejected,
  }
}

/**
 * A fingerprint of a session's files, for deciding whether anything changed.
 *
 * Segment files are written once and never rewritten, so the set of names plus
 * the byte total is enough: a change means a new file appeared. Cheap enough
 * to run on a poll, and it cannot be fooled by a clock.
 */
export function fingerprint(scan: SessionScan): string {
  const names = scan.parsed.map((p) => p.name).join(',')
  return `${scan.parsed.length}:${scan.bytes}:${names}`
}
