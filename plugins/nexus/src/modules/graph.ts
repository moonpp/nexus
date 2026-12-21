/**
 * Module 3 — Neural Workspace: the session knowledge graph.
 *
 * A bounded, in-memory directed graph of what happened in a session, built
 * from real engine events by `collector.ts`. Pure: no mods API, no clock, no
 * randomness. Ids and timestamps are supplied by the caller so the whole thing
 * is deterministic and testable.
 *
 * Two commitments from the brief shape the model:
 *
 *  1. **Observed vs inferred.** Every edge carries `provenance`. An edge is
 *     `observed` only when a single engine event stated it — a `tool.call` for
 *     Edit names the file it modifies, so `modifies` is observed. Anything
 *     reconstructed by correlation (which prompt "caused" a tool call five
 *     steps later) is `inferred`, and says so, because presenting a guess as a
 *     fact is how a provenance tool becomes worse than no tool.
 *
 *  2. **Secrets stay out.** Node payloads pass through `redactDeep` before
 *     storage when redaction is on, and `storeContent: false` keeps text out
 *     altogether, leaving metadata.
 *
 * Eviction is oldest-first and removes a node's edges with it, so the graph
 * can never hold a dangling edge.
 */

import { redactDeep } from '../kernel/redact.ts'

/** The node categories the brief names. */
export type NodeKind =
  | 'prompt'
  | 'task'
  | 'request'
  | 'tool'
  | 'document'
  | 'file'
  | 'url'
  | 'change'
  | 'test'
  | 'error'
  | 'decision'
  | 'output'
  | 'claim'
  | 'evidence'
  | 'session'

/** The relationship kinds the brief names. */
export type EdgeKind =
  | 'caused-by'
  | 'reads-from'
  | 'modifies'
  | 'depends-on'
  | 'supports'
  | 'contradicts'
  | 'generated-by'
  | 'tested-by'
  | 'references'

/**
 * Whether a relationship was stated by an event or reconstructed.
 *
 * `observed` means one engine event carried both ends of the relationship.
 * `inferred` means NEXUS correlated it — by time, by turn id, by ordering —
 * and it may be wrong. The UI must render the two differently.
 */
export type Provenance = 'observed' | 'inferred'

export interface GraphNode {
  id: string
  kind: NodeKind
  /** Short human label, already redacted when redaction is on. */
  label: string
  /** When this node was created, ms since epoch. */
  at: number
  /** Which turn it belongs to, when the event carried one. */
  turnId?: string
  /** Free-form, redacted, and omitted entirely when storeContent is false. */
  data?: Record<string, unknown>
}

export interface GraphEdge {
  id: string
  from: string
  to: string
  kind: EdgeKind
  provenance: Provenance
  /** Why NEXUS believes this edge exists. Required for `inferred` edges. */
  basis: string
  at: number
}

export interface GraphOptions {
  /** Maximum nodes retained. Oldest are evicted first, with their edges. */
  maxNodes: number
  /** Store `data` payloads and full labels. When false, metadata only. */
  storeContent: boolean
  /** Run secret redaction over labels and payloads before storing. */
  redactSecrets: boolean
}

export interface GraphStats {
  nodes: number
  edges: number
  evictedNodes: number
  evictedEdges: number
  /** How many secret-shaped values were removed before storage. */
  redactions: number
  byKind: Partial<Record<NodeKind, number>>
  byEdgeKind: Partial<Record<EdgeKind, number>>
  observedEdges: number
  inferredEdges: number
}

/** A node plus its immediate relationships, for an inspector panel. */
export interface NodeDetail {
  node: GraphNode
  incoming: { edge: GraphEdge; node: GraphNode }[]
  outgoing: { edge: GraphEdge; node: GraphNode }[]
}

export interface TraceOptions {
  /** How many hops to follow. */
  depth: number
  /** Follow edges forwards (`out`), backwards (`in`), or both. */
  direction: 'in' | 'out' | 'both'
  /** Restrict to these edge kinds. */
  kinds?: readonly EdgeKind[]
  /** Include inferred edges. Default true; set false for observed-only. */
  includeInferred?: boolean
}

export interface SearchQuery {
  /** Case-insensitive substring of the label. */
  text?: string
  kinds?: readonly NodeKind[]
  turnId?: string
  /** Only nodes at or after this time. */
  since?: number
  /** Only nodes at or before this time. */
  until?: number
  limit?: number
}

const MAX_LABEL = 160

/**
 * Node kinds whose label is the content itself rather than metadata.
 *
 * With `storeContent: false` these get a size-only label, because a label
 * derived from a prompt or an answer *is* the content — excluding the `data`
 * payload while keeping the label would leak exactly what the setting is meant
 * to withhold. A path or a model name is metadata and is kept either way.
 */
const CONTENT_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'prompt',
  /*
   * `task` is here because a turn's label is its prompt text.
   *
   * Found by reading a real metadata-only journal: the `prompt` node was
   * correctly withheld and the `task` node beside it carried the same first
   * line verbatim. That is the second time a label has leaked content this
   * flag was supposed to withhold — the first was the prompt node itself —
   * which is why `every node kind is checked for leaked content` exists as a
   * property test rather than another per-kind assertion.
   *
   * Nothing identifying is lost: a task node carries its `turnId` as a field.
   */
  'task',
  'output',
  'claim',
  'evidence',
  'document',
])

/**
 * A session's knowledge graph.
 *
 * Insertion-ordered, bounded, with adjacency indexes so an inspector can
 * answer "what touched this file" without scanning every edge.
 */
/**
 * The sequence number inside an id minted by `#nextId`.
 *
 * Ids are a one-letter prefix (`n` for a node, `e` for an edge) followed by a
 * decimal from a single shared counter, so the number alone orders nodes and
 * edges against each other. Returns -1 for anything that is not in that form,
 * which sorts such an id *before* every real one rather than silently after:
 * an unparseable id must not be mistaken for the newest thing in the graph.
 */
function seqOf(id: string): number {
  const n = Number(id.slice(1))
  return Number.isInteger(n) && n >= 0 ? n : -1
}

export class SessionGraph {
  readonly #nodes = new Map<string, GraphNode>()
  readonly #edges = new Map<string, GraphEdge>()
  /** node id -> outgoing edge ids */
  readonly #out = new Map<string, Set<string>>()
  /** node id -> incoming edge ids */
  readonly #in = new Map<string, Set<string>>()
  /** Stable key -> node id, so repeated mentions of one file reuse its node. */
  readonly #byKey = new Map<string, string>()

  #evictedNodes = 0
  #evictedEdges = 0
  #redactions = 0
  #seq = 0

  /*
   * A plain field, not a constructor parameter property.
   *
   * Node's `--experimental-strip-types` erases types without transforming
   * syntax and rejects parameter properties. Claude Code's own loader does
   * accept them, so this is a constraint of the Node test runner rather than
   * of the mods runtime — but the pure core has to load in both, so the
   * plugin avoids the syntax either loader refuses.
   */
  #options: GraphOptions

  constructor(options: GraphOptions) {
    this.#options = options
  }

  /** Replace the options, e.g. after the user changes a setting. */
  configure(options: GraphOptions): void {
    this.#options = options
    this.#evictIfNeeded()
  }

  get size(): number {
    return this.#nodes.size
  }

  get edgeCount(): number {
    return this.#edges.size
  }

  /** Mint an id that is unique within this graph and stable across a run. */
  #nextId(prefix: string): string {
    this.#seq += 1
    return `${prefix}${this.#seq}`
  }

  #clean(text: string): string {
    let out = text
    if (this.#options.redactSecrets) {
      const result = redactDeep(out)
      this.#redactions += result.count
      out = result.value
    }
    return out.length > MAX_LABEL ? `${out.slice(0, MAX_LABEL - 1)}…` : out
  }

  /**
   * Add a node, or return the existing one when `key` has been seen.
   *
   * `key` is how a file, URL or document keeps one node across many mentions:
   * pass a stable string such as `file:src/a.ts`. Omit it for inherently
   * unique things like a prompt or a request.
   */
  addNode(input: {
    kind: NodeKind
    label: string
    at: number
    turnId?: string
    data?: Record<string, unknown>
    key?: string
  }): GraphNode {
    if (input.key !== undefined) {
      const existing = this.#byKey.get(input.key)
      if (existing !== undefined) {
        const node = this.#nodes.get(existing)
        if (node !== undefined) return node
        // The node was evicted; fall through and create a fresh one.
        this.#byKey.delete(input.key)
      }
    }

    const withholdLabel = !this.#options.storeContent && CONTENT_KINDS.has(input.kind)

    const node: GraphNode = {
      id: this.#nextId('n'),
      kind: input.kind,
      // No size hint: the length available here is of an already-derived
      // label, not of the original content, so reporting it would mislead.
      label: withholdLabel ? `${input.kind} (content not stored)` : this.#clean(input.label),
      at: input.at,
    }
    if (input.turnId !== undefined) node.turnId = input.turnId

    if (this.#options.storeContent && input.data !== undefined) {
      let data = input.data
      if (this.#options.redactSecrets) {
        const result = redactDeep(data)
        this.#redactions += result.count
        data = result.value
      }
      node.data = data
    }

    this.#nodes.set(node.id, node)
    if (input.key !== undefined) this.#byKey.set(input.key, node.id)
    this.#evictIfNeeded()
    return node
  }

  /**
   * Relate two nodes.
   *
   * An `inferred` edge must carry a non-empty `basis`: it is what the UI shows
   * to explain a relationship NEXUS reconstructed rather than observed.
   * Returns null when either endpoint is absent (for instance already evicted).
   */
  addEdge(input: {
    from: string
    to: string
    kind: EdgeKind
    provenance: Provenance
    basis: string
    at: number
  }): GraphEdge | null {
    if (!this.#nodes.has(input.from) || !this.#nodes.has(input.to)) return null
    if (input.from === input.to) return null
    if (input.provenance === 'inferred' && input.basis.trim() === '') {
      throw new Error('an inferred edge needs a basis')
    }

    // Collapse a duplicate relationship rather than growing the graph.
    for (const edgeId of this.#out.get(input.from) ?? []) {
      const existing = this.#edges.get(edgeId)
      if (existing !== undefined && existing.to === input.to && existing.kind === input.kind) {
        // An observed statement upgrades a previously inferred one.
        if (existing.provenance === 'inferred' && input.provenance === 'observed') {
          existing.provenance = 'observed'
          existing.basis = input.basis
        }
        return existing
      }
    }

    const edge: GraphEdge = {
      id: this.#nextId('e'),
      from: input.from,
      to: input.to,
      kind: input.kind,
      provenance: input.provenance,
      basis: input.basis,
      at: input.at,
    }
    this.#edges.set(edge.id, edge)
    this.#index(edge)
    return edge
  }

  #index(edge: GraphEdge): void {
    let out = this.#out.get(edge.from)
    if (out === undefined) {
      out = new Set()
      this.#out.set(edge.from, out)
    }
    out.add(edge.id)

    let inc = this.#in.get(edge.to)
    if (inc === undefined) {
      inc = new Set()
      this.#in.set(edge.to, inc)
    }
    inc.add(edge.id)
  }

  /** Drop oldest nodes until the cap is met, removing their edges too. */
  #evictIfNeeded(): void {
    const cap = Math.max(0, this.#options.maxNodes)
    while (this.#nodes.size > cap) {
      const oldest = this.#nodes.keys().next()
      if (oldest.done === true) break
      this.#removeNode(oldest.value)
      this.#evictedNodes += 1
    }
  }

  #removeNode(id: string): void {
    for (const edgeId of [...(this.#out.get(id) ?? []), ...(this.#in.get(id) ?? [])]) {
      const edge = this.#edges.get(edgeId)
      if (edge === undefined) continue
      this.#edges.delete(edgeId)
      this.#out.get(edge.from)?.delete(edgeId)
      this.#in.get(edge.to)?.delete(edgeId)
      this.#evictedEdges += 1
    }
    this.#out.delete(id)
    this.#in.delete(id)
    this.#nodes.delete(id)
    for (const [key, nodeId] of this.#byKey) {
      if (nodeId === id) this.#byKey.delete(key)
    }
  }

  node(id: string): GraphNode | undefined {
    return this.#nodes.get(id)
  }

  /** Insertion order, oldest first. */
  nodes(): readonly GraphNode[] {
    return [...this.#nodes.values()]
  }

  edges(): readonly GraphEdge[] {
    return [...this.#edges.values()]
  }

  /**
   * The highest id number minted so far: a watermark for an incremental reader.
   *
   * Nodes and edges share one counter, so a single number marks a point in the
   * graph's history for both.
   */
  get sequence(): number {
    return this.#seq
  }

  /**
   * Everything minted after `afterSeq`, in insertion order.
   *
   * This is how the journal writes a turn's delta instead of re-serialising
   * the whole graph every turn. It reports what it could NOT give back as
   * well: a node evicted before anyone asked for it is gone, and a reader
   * that is not told so would reconstruct a graph with holes in it and no
   * idea they were there.
   *
   * `evictedSince` counts evictions over the whole session rather than since
   * `afterSeq` — the graph does not keep per-range eviction history — so a
   * caller should report it as a running total, which is what it is.
   */
  since(afterSeq: number): {
    nodes: GraphNode[]
    edges: GraphEdge[]
    sequence: number
    evictedNodes: number
    evictedEdges: number
  } {
    const nodes: GraphNode[] = []
    const edges: GraphEdge[] = []
    for (const node of this.#nodes.values()) {
      if (seqOf(node.id) > afterSeq) nodes.push(node)
    }
    for (const edge of this.#edges.values()) {
      if (seqOf(edge.id) > afterSeq) edges.push(edge)
    }
    return {
      nodes,
      edges,
      sequence: this.#seq,
      evictedNodes: this.#evictedNodes,
      evictedEdges: this.#evictedEdges,
    }
  }

  /** A node with its immediate neighbours, for the source inspector. */
  detail(id: string): NodeDetail | null {
    const node = this.#nodes.get(id)
    if (node === undefined) return null

    const incoming: NodeDetail['incoming'] = []
    for (const edgeId of this.#in.get(id) ?? []) {
      const edge = this.#edges.get(edgeId)
      const other = edge === undefined ? undefined : this.#nodes.get(edge.from)
      if (edge !== undefined && other !== undefined) incoming.push({ edge, node: other })
    }

    const outgoing: NodeDetail['outgoing'] = []
    for (const edgeId of this.#out.get(id) ?? []) {
      const edge = this.#edges.get(edgeId)
      const other = edge === undefined ? undefined : this.#nodes.get(edge.to)
      if (edge !== undefined && other !== undefined) outgoing.push({ edge, node: other })
    }

    return { node, incoming, outgoing }
  }

  /**
   * Breadth-first dependency trace from a node.
   *
   * Returns the reachable nodes and the edges walked, so a UI can highlight a
   * subgraph. Cycles are handled: a node is visited once.
   */
  trace(id: string, options: TraceOptions): { nodes: GraphNode[]; edges: GraphEdge[] } {
    const start = this.#nodes.get(id)
    if (start === undefined) return { nodes: [], edges: [] }

    const allowInferred = options.includeInferred ?? true
    const kinds = options.kinds === undefined ? null : new Set(options.kinds)

    const seen = new Set<string>([id])
    const nodes: GraphNode[] = [start]
    const edges: GraphEdge[] = []
    let frontier = [id]

    for (let hop = 0; hop < options.depth && frontier.length > 0; hop += 1) {
      const next: string[] = []
      for (const current of frontier) {
        const edgeIds: string[] = []
        if (options.direction === 'out' || options.direction === 'both') {
          edgeIds.push(...(this.#out.get(current) ?? []))
        }
        if (options.direction === 'in' || options.direction === 'both') {
          edgeIds.push(...(this.#in.get(current) ?? []))
        }

        for (const edgeId of edgeIds) {
          const edge = this.#edges.get(edgeId)
          if (edge === undefined) continue
          if (!allowInferred && edge.provenance === 'inferred') continue
          if (kinds !== null && !kinds.has(edge.kind)) continue

          const otherId = edge.from === current ? edge.to : edge.from
          const other = this.#nodes.get(otherId)
          if (other === undefined) continue

          edges.push(edge)
          if (seen.has(otherId)) continue
          seen.add(otherId)
          nodes.push(other)
          next.push(otherId)
        }
      }
      frontier = next
    }

    return { nodes, edges }
  }

  /** Filter and search nodes. */
  search(query: SearchQuery): GraphNode[] {
    const needle = query.text?.toLowerCase()
    const kinds = query.kinds === undefined ? null : new Set(query.kinds)
    const out: GraphNode[] = []
    const limit = query.limit ?? Number.POSITIVE_INFINITY

    for (const node of this.#nodes.values()) {
      if (kinds !== null && !kinds.has(node.kind)) continue
      if (query.turnId !== undefined && node.turnId !== query.turnId) continue
      if (query.since !== undefined && node.at < query.since) continue
      if (query.until !== undefined && node.at > query.until) continue
      if (needle !== undefined && !node.label.toLowerCase().includes(needle)) continue
      out.push(node)
      if (out.length >= limit) break
    }

    return out
  }

  /**
   * Group nodes for the clustered view.
   *
   * Clusters by turn when a turn id is present, and by kind otherwise, which
   * is the grouping that makes a session graph readable: one cluster per turn,
   * with the session-level nodes gathered by type.
   */
  clusters(): { key: string; label: string; nodeIds: string[] }[] {
    const groups = new Map<string, { label: string; nodeIds: string[] }>()
    for (const node of this.#nodes.values()) {
      const key = node.turnId !== undefined ? `turn:${node.turnId}` : `kind:${node.kind}`
      const label = node.turnId !== undefined ? `turn ${node.turnId}` : node.kind
      let group = groups.get(key)
      if (group === undefined) {
        group = { label, nodeIds: [] }
        groups.set(key, group)
      }
      group.nodeIds.push(node.id)
    }
    return [...groups.entries()].map(([key, g]) => ({ key, label: g.label, nodeIds: g.nodeIds }))
  }

  /** Ordered events for the timeline and for session replay. */
  timeline(): { at: number; nodeId: string; kind: NodeKind; label: string }[] {
    return [...this.#nodes.values()]
      .map((n) => ({ at: n.at, nodeId: n.id, kind: n.kind, label: n.label }))
      .sort((a, b) => a.at - b.at)
  }

  stats(): GraphStats {
    const byKind: Partial<Record<NodeKind, number>> = {}
    for (const node of this.#nodes.values()) {
      byKind[node.kind] = (byKind[node.kind] ?? 0) + 1
    }
    const byEdgeKind: Partial<Record<EdgeKind, number>> = {}
    let observed = 0
    let inferred = 0
    for (const edge of this.#edges.values()) {
      byEdgeKind[edge.kind] = (byEdgeKind[edge.kind] ?? 0) + 1
      if (edge.provenance === 'observed') observed += 1
      else inferred += 1
    }

    return {
      nodes: this.#nodes.size,
      edges: this.#edges.size,
      evictedNodes: this.#evictedNodes,
      evictedEdges: this.#evictedEdges,
      redactions: this.#redactions,
      byKind,
      byEdgeKind,
      observedEdges: observed,
      inferredEdges: inferred,
    }
  }

  /** Serialise for `/nexus export` and for the dashboard snapshot. */
  toJSON(): {
    version: 1
    nodes: GraphNode[]
    edges: GraphEdge[]
    stats: GraphStats
  } {
    return {
      version: 1,
      nodes: this.nodes() as GraphNode[],
      edges: this.edges() as GraphEdge[],
      stats: this.stats(),
    }
  }

  clear(): void {
    this.#nodes.clear()
    this.#edges.clear()
    this.#out.clear()
    this.#in.clear()
    this.#byKey.clear()
    this.#evictedNodes = 0
    this.#evictedEdges = 0
    this.#redactions = 0
    this.#seq = 0
  }
}

/** Human-readable edge label for the UI. */
export function edgeLabel(kind: EdgeKind): string {
  switch (kind) {
    case 'caused-by':
      return 'caused by'
    case 'reads-from':
      return 'reads from'
    case 'modifies':
      return 'modifies'
    case 'depends-on':
      return 'depends on'
    case 'supports':
      return 'supports'
    case 'contradicts':
      return 'contradicts'
    case 'generated-by':
      return 'generated by'
    case 'tested-by':
      return 'tested by'
    case 'references':
      return 'references'
  }
}
