/**
 * Session-scoped runtime state, shared between hooks.
 *
 * The mods documentation is explicit that this is the intended mechanism:
 * "a mod's hooks share the variables in its file, so what one hook records,
 * another can show". This module holds that shared state behind a small API so
 * the hooks in `register.ts` stay thin and the state stays testable.
 *
 * Everything here is in memory and bounded. Nothing is written to disk by this
 * module; persistence is `adapters/store.ts` and is opt-in per the retention
 * setting.
 *
 * State resets when the hooks module reloads, which is expected: Claude Code
 * re-runs `register` on reload and a fresh session is a fresh graph.
 */

import { DEFAULT_SETTINGS, type NexusSettings } from './settings.ts'
import { Collector } from '../modules/collector.ts'
import { SessionGraph } from '../modules/graph.ts'
import type { RouteDecision, Tier } from '../modules/router.ts'
import type { Finding } from '../modules/guardian.ts'
import type { CriticReport } from '../modules/critic.ts'
import type { ProvenanceReport } from '../modules/verifier.ts'
import type { Correction, StructureHint } from '../modules/prompt-architect.ts'

/**
 * What became of a routing decision once the response arrived.
 *
 * The distinction exists because a request is not an outcome. NEXUS asked for
 * Haiku on a real session, the engine rejected the alias, the step failed and
 * a fallback answered on Opus 4.8 — and the old record said only
 * `toModel: 'haiku'`, which reads as a success. Separating these three is what
 * makes the Intelligence panel honest.
 */
export type RoutingOutcome =
  /** The response has not arrived yet. */
  | 'pending'
  /** NEXUS did not switch, so there is nothing to confirm. */
  | 'kept'
  /** The model that answered is the one NEXUS asked for. */
  | 'applied'
  /** Something else answered: an engine fallback, or a model override. */
  | 'diverged'
  /** The step reported no usage, so nothing can be concluded. */
  | 'no-usage'
  /**
   * Something else answered, and the pair is a documented safety-classifier
   * fallback. The requested model is fine — the *content* was flagged — so
   * this must not count against the model's availability.
   */
  | 'safety-fallback'

/** A routing decision as recorded for the Intelligence panel. */
export interface RoutingRecord {
  turnId: string
  stepIndex: number
  /**
   * The model the engine resolved for this step, before NEXUS looked at it.
   * This is `turn.step`'s `e.model`.
   */
  engineResolved: string
  /** What NEXUS asked for, or null when it kept the engine's choice. */
  requested: string | null
  /**
   * The model that actually answered, from the step result's `usage.model`.
   * Null until the response arrives, and null when none was reported.
   */
  actual: string | null
  tier: Tier | 'unknown'
  action: 'keep' | 'switch'
  reason: string
  /**
   * A prediction made *before* the request. Never read it as a result: a
   * `cheaper-tokens` expectation on a `diverged` outcome means the saving did
   * not happen.
   */
  expectation: RouteDecision['expectation']
  outcome: RoutingOutcome
  at: number
}

/** What NEXUS has observed about one model id this session. */
export interface ModelObservation {
  /** How many times NEXUS asked for it. */
  requested: number
  /** How many times it actually answered. */
  answered: number
  /**
   * Times a request for it came back on a different model, excluding
   * documented safety-classifier fallbacks.
   */
  diverged: number
  /** Times a safety classifier re-ran the request elsewhere. Not a fault. */
  safetyFallbacks: number
  /** True once NEXUS has decided to stop asking for it. */
  unavailable: boolean
  /** Why NEXUS believes it is unavailable. */
  note: string | null
  lastAt: number
}

/**
 * How many ambiguous divergences before a model is set aside.
 *
 * One is not enough. A request can come back on another model because the
 * primary was briefly overloaded, or because `--fallback-model` is configured
 * — both transient, and blacklisting on the first occurrence would give up a
 * working model for the rest of the session. A hard rejection is different:
 * the step reports no usage at all, and that is acted on immediately.
 */
export const DIVERGENCE_TOLERANCE = 2

/** Token usage for one model request, in the API's own field names. */
export interface UsageRecord {
  turnId: string
  stepIndex: number
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  at: number
}

/** A tool call Guardian raised findings on. */
export interface FindingRecord {
  tool: string
  findings: Finding[]
  at: number
  /** What happened to the call. `asked` means it reached the permission prompt. */
  outcome: 'passed' | 'denied' | 'asked'
  /**
   * The turn that was open when the call happened.
   *
   * A **correlation**. `tool.call` carries `agentId` but no `turnId`, so this
   * is NEXUS's attribution from `currentTurnId`, and the name says so rather
   * than letting a reader take it for an observed fact.
   */
  correlatedTurnId?: string
}

/** A prompt the Architect looked at. */
export interface PromptRecord {
  at: number
  /**
   * The turn this prompt opened, when `prompt.submit` carried one.
   *
   * Observed, not correlated: the event states it.
   */
  turnId?: string
  /** True when the Architect found something to correct. */
  changed: boolean
  /**
   * True when the correction was actually submitted.
   *
   * Separate from `changed` for the same reason the router separates requested
   * from actual: in `confirm` mode the user can decline, and in a `claude -p`
   * run there is nobody to ask, so `$.ui.ask` rejects and the prompt goes
   * through exactly as typed. Reporting `changed` as though it were applied
   * would claim a correction that never reached the model.
   */
  applied: boolean
  /** Why the correction was not applied, when it was not. */
  notAppliedReason?: string
  corrections: Correction[]
  hints: StructureHint[]
  skipped?: string
  /** Lengths only, so the record is useful without storing prompt text. */
  originalLength: number
  revisedLength: number
}

/**
 * A ring buffer. Every NEXUS log is bounded, so a long session cannot grow
 * memory without limit (the brief calls for "bounded logs and retention
 * settings").
 */
export class Ring<T> {
  readonly #items: T[] = []
  #dropped = 0

  /**
   * A plain field rather than a constructor parameter property.
   *
   * Claude Code's own `.ts` loading handles parameter properties — the mods
   * test kit runs this file — but Node's `--experimental-strip-types` erases
   * types without transforming syntax and rejects them. The Node runner is
   * how the pure core is tested, so the plugin avoids the syntax that only
   * one of the two loaders accepts: parameter properties, enums, namespaces
   * and decorators.
   */
  readonly capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
  }

  push(item: T): void {
    this.#items.push(item)
    while (this.#items.length > this.capacity) {
      this.#items.shift()
      this.#dropped += 1
    }
  }

  /** Newest last. */
  all(): readonly T[] {
    return this.#items
  }

  get size(): number {
    return this.#items.length
  }

  /** How many entries fell off the front. Surfaced so the UI can say so. */
  get dropped(): number {
    return this.#dropped
  }

  last(): T | undefined {
    return this.#items[this.#items.length - 1]
  }

  clear(): void {
    this.#items.length = 0
    this.#dropped = 0
  }
}

/**
 * What the journal has done this session.
 *
 * All of it is derived from writes that actually happened: `segments` and
 * `bytesWritten` count completed `$.fs.write` calls, not attempted ones, so a
 * failed write leaves the figures alone and sets `lastError`.
 */
export interface JournalRuntime {
  /** False until a session segment has been written. */
  active: boolean
  /** From `$.session.id()`, already made safe as a directory name. */
  sessionId: string
  /**
   * A nonce unique to this run of the writer, in every filename.
   *
   * The mods filesystem API has no atomic create, so two runs cannot be
   * stopped from choosing the same directory. They can be stopped from
   * writing the same *file*, and this is how.
   */
  runId: string
  /** The resolved session directory, or '' before the first write. */
  directory: string
  /**
   * Bumped by `/nexus clear`, which gives the journal a new directory.
   *
   * A clear resets the graph's id counter, so continuing to write into the
   * same directory would produce two different nodes sharing an id and a
   * reader would drop one of them as a duplicate.
   */
  generation: number
  /** Next segment index to use. 0 is the session segment. */
  nextIndex: number
  segments: number
  bytesWritten: number
  /** Graph watermark at the last flush, so the next delta starts after it. */
  graphSequence: number
  /** Total records each ring had produced at the last flush. */
  flushed: { routing: number; usage: number; prompts: number; findings: number }
  /** Why the journal stopped writing, when it has. */
  stoppedBecause: string | null
  /** The most recent write failure, kept for `/nexus journal`. */
  lastError: string | null
}

export function createJournalRuntime(): JournalRuntime {
  return {
    active: false,
    sessionId: '',
    runId: '',
    directory: '',
    generation: 0,
    nextIndex: 0,
    segments: 0,
    bytesWritten: 0,
    graphSequence: 0,
    flushed: { routing: 0, usage: 0, prompts: 0, findings: 0 },
    stoppedBecause: null,
    lastError: null,
  }
}

export interface RouterRuntime {
  /** Where the most recent actual switch happened: turn and step. */
  lastSwitch: { turnId: string; stepIndex: number } | null
  /** Tier most recently selected, or null. */
  lastTier: Tier | null
  /** A tier pinned by the user with `/nexus model`. */
  forcedTier: Tier | null
  /** Highest plan-limit pressure observed this session, 0..1. */
  rateLimitPressure: number
  /** Context-window fill 0..1 from the last reading, or null if unreported. */
  contextPressure: number | null
  /**
   * The model NEXUS routed the current turn to, so the whole turn stays on it.
   * Cleared when the turn completes.
   */
  turnModel: { turnId: string; model: string } | null
  /**
   * What NEXUS has learned about each model id it has seen or asked for.
   *
   * Written from real observation only: the engine's resolved model, and the
   * model that answered. Nothing here is assumed from a catalogue.
   */
  models: Map<string, ModelObservation>
}

export interface NexusState {
  settings: NexusSettings
  /** The session knowledge graph, built from real engine events. */
  graph: SessionGraph
  /** Turns engine events into graph nodes and edges. */
  collector: Collector
  /**
   * Request node id for the step currently in flight, keyed by `turnId:index`.
   * A turn can have several steps and a subagent's steps interleave, so the
   * key carries both rather than assuming one request at a time.
   */
  openRequests: Map<string, string>
  /**
   * The turn currently running, or null when idle.
   *
   * `tool.call` carries `agentId` but **no** `turnId`, so attributing a tool
   * call to a turn is a correlation NEXUS makes, not a fact the engine states.
   * Set by `turn.start`, cleared by `turn.complete`.
   */
  currentTurnId: string | null
  /**
   * Guardian's findings for a tool call in flight, keyed by `tool_use_id`.
   *
   * Guardian's hook runs inside the collector's, so it cannot write to the
   * graph node itself — the node's outcome is only known once the call
   * resolves. It leaves its findings here and the collector picks them up.
   */
  pendingFindings: Map<string, Finding[]>
  /** Graph node id for a tool call in flight, keyed by `tool_use_id`. */
  toolNodes: Map<string, string>
  /** Resolved once at session start; '' until then. */
  sessionModel: string
  /** Absolute project root, or '' before session start. */
  projectRoot: string
  /** Which app this session draws on, when known. */
  surface: string
  /** True once `session.start` has completed. */
  started: boolean
  /** Set when loading settings failed, so the UI can say the defaults are in use. */
  settingsError: string | null
  /** True when a repaired setting was written back to the store this session. */
  settingsRepaired: boolean
  /** What the persistent journal has written, if it is on at all. */
  journal: JournalRuntime
  router: RouterRuntime
  routing: Ring<RoutingRecord>
  usage: Ring<UsageRecord>
  prompts: Ring<PromptRecord>
  findings: Ring<FindingRecord>
  /** The text of the most recent user prompt, used as the routing signal. */
  lastPromptText: string
  /**
   * The most recently completed main-thread turn, for the critic to check.
   *
   * Only the main loop: a subagent's turn has its own answer, and critiquing
   * one against the user's prompt would compare unrelated things.
   */
  lastTurn: { turnId: string; prompt: string; answer: string; at: number } | null
  /** The critic's most recent report, so the dashboard can show it. */
  lastCritique: CriticReport | null
  /** The verifier's most recent provenance report. */
  lastProvenance: ProvenanceReport | null
  /** Count of hook failures, so a degraded module is visible rather than silent. */
  failures: Ring<{ event: string; message: string; at: number }>
}

function freshRouterRuntime(): RouterRuntime {
  return {
    lastSwitch: null,
    lastTier: null,
    forcedTier: null,
    rateLimitPressure: 0,
    contextPressure: null,
    turnModel: null,
    models: new Map<string, ModelObservation>(),
  }
}

/** Build an empty state. Exported so tests can start from a known baseline. */
export function createState(): NexusState {
  const settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as NexusSettings
  const graph = new SessionGraph({
    maxNodes: settings.workspace.maxNodes,
    storeContent: settings.workspace.storeContent,
    redactSecrets: settings.guardian.redactSecrets,
  })
  return {
    settings,
    graph,
    collector: new Collector(graph),
    openRequests: new Map<string, string>(),
    currentTurnId: null,
    pendingFindings: new Map<string, Finding[]>(),
    toolNodes: new Map<string, string>(),
    sessionModel: '',
    projectRoot: '',
    surface: '',
    started: false,
    settingsError: null,
    settingsRepaired: false,
    journal: createJournalRuntime(),
    router: freshRouterRuntime(),
    routing: new Ring<RoutingRecord>(500),
    usage: new Ring<UsageRecord>(500),
    prompts: new Ring<PromptRecord>(200),
    findings: new Ring<FindingRecord>(300),
    lastPromptText: '',
    lastTurn: null,
    lastCritique: null,
    lastProvenance: null,
    failures: new Ring<{ event: string; message: string; at: number }>(50),
  }
}

/**
 * The single shared instance the hooks read and write.
 *
 * Module-level rather than passed around, because Claude Code calls each hook
 * independently and there is nowhere else to hang it.
 */
export const state: NexusState = createState()

/** Reset everything except the loaded settings. Used by `/nexus clear`. */
export function clearRecords(target: NexusState = state): void {
  target.routing.clear()
  target.usage.clear()
  target.prompts.clear()
  target.findings.clear()
  target.failures.clear()
  target.graph.clear()
  target.collector.reset()
  target.openRequests.clear()
  target.currentTurnId = null
  target.pendingFindings.clear()
  target.toolNodes.clear()
  target.lastPromptText = ''
  target.lastTurn = null
  target.lastCritique = null
  target.lastProvenance = null
  target.router.models.clear()
  target.router = freshRouterRuntime()

  /*
   * Start a new journal stream rather than resetting it.
   *
   * `nextIndex` must not go back to 0: a segment file is written once and
   * never rewritten, and reusing an index would overwrite one. And because
   * `graph.clear()` has just reset the id counter, the next nodes would reuse
   * ids already on disk — so the stream moves to a new directory, where those
   * ids are unique again.
   *
   * `bytesWritten` and `segments` deliberately carry over: they are what this
   * session has actually spent, and the write budget is about the session, not
   * about one stream within it.
   */
  target.journal.generation += 1
  target.journal.active = false
  target.journal.directory = ''
  target.journal.nextIndex = 0
  target.journal.graphSequence = 0
  target.journal.flushed = { routing: 0, usage: 0, prompts: 0, findings: 0 }
}

/** Record that a hook failed, without throwing further. */
export function noteFailure(event: string, error: unknown, target: NexusState = state): void {
  const message = error instanceof Error ? error.message : String(error)
  target.failures.push({ event, message, at: Date.now() })
}

/** Totals across every recorded request. */
export interface UsageTotals {
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Per-model breakdown, keyed by the model id the API reported. */
  byModel: Record<string, { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number }>
}

export function totalUsage(records: readonly UsageRecord[]): UsageTotals {
  const totals: UsageTotals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, byModel: {} }

  for (const r of records) {
    totals.requests += 1
    totals.input += r.input_tokens
    totals.output += r.output_tokens
    totals.cacheRead += r.cache_read_input_tokens
    totals.cacheWrite += r.cache_creation_input_tokens

    const bucket = totals.byModel[r.model] ?? { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    bucket.requests += 1
    bucket.input += r.input_tokens
    bucket.output += r.output_tokens
    bucket.cacheRead += r.cache_read_input_tokens
    bucket.cacheWrite += r.cache_creation_input_tokens
    totals.byModel[r.model] = bucket
  }

  return totals
}

// --- Model observation ----------------------------------------------------

function observation(target: NexusState, model: string): ModelObservation {
  let entry = target.router.models.get(model)
  if (entry === undefined) {
    entry = {
      requested: 0,
      answered: 0,
      diverged: 0,
      safetyFallbacks: 0,
      unavailable: false,
      note: null,
      lastAt: 0,
    }
    target.router.models.set(model, entry)
  }
  return entry
}

/**
 * Register a model id NEXUS has merely seen, without crediting it a request
 * or an answer. Used for the model the engine resolved on its own, so
 * `/nexus models` can show what this environment actually uses.
 */
export function noteModelSeen(model: string, at: number, target: NexusState = state): void {
  const entry = observation(target, model)
  if (entry.lastAt < at) entry.lastAt = at
}

/** Record that NEXUS asked for a model. */
export function noteModelRequested(model: string, at: number, target: NexusState = state): void {
  const entry = observation(target, model)
  entry.requested += 1
  entry.lastAt = at
}

/** Record that a model actually answered a request. */
export function noteModelAnswered(model: string, at: number, target: NexusState = state): void {
  const entry = observation(target, model)
  entry.answered += 1
  entry.lastAt = at
  // Evidence of success clears earlier doubt, including a part-way divergence
  // count: a model that answers is working, whatever happened before.
  entry.unavailable = false
  entry.diverged = 0
  entry.note = null
}

/**
 * Record a hard rejection: NEXUS asked for the model and the step reported no
 * usage at all, so nothing ran on it.
 *
 * Acted on immediately. This is the alias case — the engine answers
 * `unrecognized_model`, fails the step and retries elsewhere — and repeating
 * it every turn is the behaviour the ledger exists to stop.
 */
export function noteModelRejected(model: string, note: string, at: number, target: NexusState = state): void {
  const entry = observation(target, model)
  entry.diverged += 1
  entry.unavailable = true
  entry.note = note
  entry.lastAt = at
}

/**
 * Record that a different model answered a request for this one.
 *
 * Only sets the model aside after `DIVERGENCE_TOLERANCE` occurrences, because
 * a single divergence is as likely to be a transient overload as a real
 * problem. A documented safety-classifier fallback never reaches here — see
 * `noteSafetyFallback`.
 */
export function noteModelDiverged(
  model: string,
  answeredOn: string,
  at: number,
  target: NexusState = state,
): { setAside: boolean; count: number } {
  const entry = observation(target, model)
  entry.diverged += 1
  entry.lastAt = at

  if (entry.diverged >= DIVERGENCE_TOLERANCE) {
    entry.unavailable = true
    entry.note = `asked for it ${entry.diverged} times and something else answered (last: ${answeredOn})`
    return { setAside: true, count: entry.diverged }
  }

  entry.note = `once came back on ${answeredOn}; still in use, ${DIVERGENCE_TOLERANCE - entry.diverged} more would set it aside`
  return { setAside: false, count: entry.diverged }
}

/**
 * Record a documented safety-classifier fallback.
 *
 * Deliberately does **not** touch `unavailable`. The model works; a classifier
 * judged the request's content and re-ran it elsewhere. Treating that as
 * unavailability would abandon a healthy model because one prompt mentioned
 * something the classifier cares about.
 */
export function noteSafetyFallback(
  model: string,
  answeredOn: string,
  at: number,
  target: NexusState = state,
): void {
  const entry = observation(target, model)
  entry.safetyFallbacks += 1
  entry.lastAt = at
  entry.note = `a safety classifier re-ran a request on ${answeredOn}; the model itself is fine`
}

/** The models NEXUS has stopped asking for. */
export function unavailableModels(target: NexusState = state): ReadonlySet<string> {
  const out = new Set<string>()
  for (const [model, entry] of target.router.models) {
    if (entry.unavailable) out.add(model)
  }
  return out
}
