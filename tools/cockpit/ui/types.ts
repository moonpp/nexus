/**
 * What the cockpit's API returns, as the UI sees it.
 *
 * Mirrors `core.ts` deliberately rather than importing it: the UI is bundled
 * for a browser and `core.ts` imports `node:crypto` and `node:path`. Keeping
 * the shapes here means the bundle stays free of Node built-ins, and the two
 * are kept honest by `tools/cockpit/tests/contract.node.spec.ts`, which
 * asserts the server's real output satisfies these types.
 */

export interface GraphNode {
  id: string
  kind: string
  label: string
  at: number
  turnId?: string
  data?: Record<string, unknown>
}

export interface GraphEdge {
  id: string
  from: string
  to: string
  kind: string
  provenance: 'observed' | 'inferred'
  /** Required for an inferred edge; the UI refuses to draw one without it. */
  basis: string
  at: number
}

export interface TurnSlice {
  turnId: string
  index: number
  at: number
  nodeIds: string[]
  edgeIds: string[]
}

export interface GraphPayload {
  sessionId: string | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  danglingEdges: GraphEdge[]
  turns: TurnSlice[]
  complete: boolean
  warnings: string[]
  rejected: { name: string; reason: string }[]
}

export interface ModelLine {
  turnId: string
  stepIndex: number
  engineResolved: string
  requested: string | null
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

export interface SessionSummary {
  id: string
  status: 'ended' | 'cut-off' | 'erased' | 'unreadable'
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
  problems: {
    warnings: string[]
    rejected: { name: string; reason: string }[]
    skipped: { name: string; reason: string }[]
  }
}

export interface SessionDetail extends SessionSummary {
  latestEvents: { id: string; kind: string; label: string; at: number; turnId: string | null }[]
  files: { label: string; references: number }[]
  tools: { name: string; calls: number }[]
  models: ModelLine[]
  usage: UsageLine[]
  usageTotals: UsageLine
  inferredEdges: { from: string; to: string; fromKind: string; toKind: string; kind: string; basis: string }[]
}

export interface Meta {
  journalRoot: string
  pollMs: number
  updateSource: string
  isLiveTokenStream: boolean
  readOnly: boolean
}

// --- what the worker and the main thread say to each other ---------------

export interface LayoutRequest {
  type: 'layout'
  /** Stable seed, so one session always lays out the same way. */
  seed: number
  nodes: { id: string; degree: number }[]
  edges: { from: number; to: number; weight: number }[]
  reducedMotion: boolean
}

export interface PinRequest {
  type: 'pin'
  index: number
  x: number
  y: number
  fixed: boolean
}

export type WorkerRequest = LayoutRequest | PinRequest | { type: 'stop' }

export interface LayoutFrame {
  type: 'frame'
  /** Positions as x,y pairs, indexed as the nodes were sent. */
  positions: Float64Array
  settled: boolean
  /** Ticks run so far, for the status line. */
  ticks: number
}
