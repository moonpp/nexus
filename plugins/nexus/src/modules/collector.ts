/**
 * Module 3 (part 2) — the real-time event collector.
 *
 * Turns engine events into graph nodes and edges. Pure: every method takes the
 * facts an event carried plus a timestamp, and writes to a `SessionGraph`. The
 * hook layer in `register.ts` supplies both.
 *
 * ## Which edges are observed and which are inferred
 *
 * This was settled by reading the engine's own type declarations, not by
 * assumption, because the brief requires inferred relationships to be labelled
 * as such rather than presented as fact.
 *
 * **Observed** — one event carried both ends:
 *   - `request --caused-by--> task`: `turn.step` carries `turnId`, minted by
 *     `turn.start`. The engine states the relationship.
 *   - `tool --modifies--> file`, `tool --reads-from--> file`: the file path is
 *     an argument of the tool call itself.
 *   - `tool --references--> url`: likewise, the URL is an argument.
 *   - `error --caused-by--> tool`: the error is that call's own result.
 *   - `output --generated-by--> task`: `turn.complete` carries the `turnId`.
 *   - `request --depends-on--> decision`: NEXUS made that routing decision for
 *     that request, in the same hook invocation.
 *
 * **Inferred** — NEXUS correlated it and could be wrong:
 *   - `task --caused-by--> prompt`: `turn.start` carries the turn's text but no
 *     prompt id. A prompt submitted while the session is idle has no `turnId`.
 *     Correlation is by exact text, else by being the most recent prompt.
 *   - `tool --caused-by--> request`: `TurnStepToolUse` is `{ name, input }`
 *     with **no id**, so a tool call cannot be matched to the request that
 *     issued it. The basis is "most recent request in the same turn".
 */

import type { EdgeKind, GraphNode, NodeKind, SessionGraph } from './graph.ts'

/** Tool-name groups, from the built-in tools' documented argument names. */
const READ_TOOLS = new Set(['Read', 'NotebookRead'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit'])
const SEARCH_TOOLS = new Set(['Grep', 'Glob'])
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch'])

/** Commands that are a test run, for the `test` node kind. */
const TEST_COMMAND =
  /\b(?:npm\s+(?:run\s+)?test|npx?\s+(?:jest|vitest|mocha|ava)|pytest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|node\s+--test|claude\s+plugin\s+test)\b/

function str(args: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = args[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** Shorten a path for a node label while keeping the identifying tail. */
export function shortPath(path: string): string {
  const normalised = path.replace(/\\/g, '/')
  const parts = normalised.split('/').filter((p) => p.length > 0)
  if (parts.length <= 3) return normalised
  return `…/${parts.slice(-3).join('/')}`
}

/** One line of prompt text, trimmed, for a node label. */
function firstLine(text: string, max = 80): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

export interface ToolCallFacts {
  tool: string
  /** The tool's arguments, as fields of the event. */
  args: Readonly<Record<string, unknown>>
  turnId?: string
  at: number
}

export interface CollectorStats {
  events: number
  /** Events that produced nothing, e.g. a tool NEXUS has no mapping for. */
  ignored: number
}

/**
 * Builds the session graph from events.
 *
 * Holds a little correlation state — the current turn, the most recent request
 * per turn, the most recent prompt — which is what makes the inferred edges
 * possible. It is bounded by construction: one entry per live turn, and turns
 * are forgotten on completion.
 */
export class Collector {
  #sessionNode: string | null = null
  #lastPrompt: { id: string; text: string } | null = null
  /** turnId -> task node id */
  readonly #tasks = new Map<string, string>()
  /** turnId -> most recent request node id */
  readonly #lastRequest = new Map<string, string>()
  /** turnId -> most recent tool node id, for attaching results */
  readonly #lastTool = new Map<string, string>()

  #events = 0
  #ignored = 0

  /** A plain field: Node's strip-only loader rejects parameter properties. */
  readonly #graph: SessionGraph

  constructor(graph: SessionGraph) {
    this.#graph = graph
  }

  stats(): CollectorStats {
    return { events: this.#events, ignored: this.#ignored }
  }

  /** Forget correlation state. Called by `/nexus clear`. */
  reset(): void {
    this.#sessionNode = null
    this.#lastPrompt = null
    this.#tasks.clear()
    this.#lastRequest.clear()
    this.#lastTool.clear()
    this.#events = 0
    this.#ignored = 0
  }

  // --- session ------------------------------------------------------------

  onSessionStart(facts: { cwd: string; model: string; surface: string | null; at: number }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'session',
      label: `session in ${shortPath(facts.cwd)}`,
      at: facts.at,
      key: 'session',
      data: { cwd: facts.cwd, model: facts.model, surface: facts.surface },
    })
    this.#sessionNode = node.id
    return node
  }

  // --- prompts ------------------------------------------------------------

  onPrompt(facts: {
    text: string
    at: number
    turnId?: string
    /** The Architect proposed a correction. */
    changed: boolean
    corrections: number
    /** The correction was actually submitted. Never assumed from `changed`. */
    applied: boolean
  }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'prompt',
      label: firstLine(facts.text),
      at: facts.at,
      ...(facts.turnId === undefined ? {} : { turnId: facts.turnId }),
      data: {
        text: facts.text,
        changed: facts.changed,
        corrections: facts.corrections,
        applied: facts.applied,
      },
    })
    this.#lastPrompt = { id: node.id, text: facts.text }

    if (this.#sessionNode !== null) {
      this.#graph.addEdge({
        from: node.id,
        to: this.#sessionNode,
        kind: 'caused-by',
        provenance: 'observed',
        basis: 'submitted in this session',
        at: facts.at,
      })
    }
    return node
  }

  // --- turns --------------------------------------------------------------

  onTurnStart(facts: { turnId: string; text: string; at: number }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'task',
      label: facts.text.trim() === '' ? `turn ${facts.turnId.slice(0, 8)}` : firstLine(facts.text),
      at: facts.at,
      turnId: facts.turnId,
      data: { turnId: facts.turnId },
    })
    this.#tasks.set(facts.turnId, node.id)

    // The turn carries its text but no prompt id, so this is a correlation.
    if (this.#lastPrompt !== null) {
      const exact = this.#lastPrompt.text.trim() === facts.text.trim()
      this.#graph.addEdge({
        from: node.id,
        to: this.#lastPrompt.id,
        kind: 'caused-by',
        provenance: 'inferred',
        basis: exact
          ? "the turn's text matches this prompt exactly, but the engine supplies no prompt id"
          : 'the most recent prompt before this turn started',
        at: facts.at,
      })
    }
    return node
  }

  onRequest(facts: {
    turnId: string
    index: number
    model: string
    at: number
    agentId?: string
  }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'request',
      label: `step ${facts.index} → ${facts.model}`,
      at: facts.at,
      turnId: facts.turnId,
      data: {
        model: facts.model,
        index: facts.index,
        ...(facts.agentId === undefined ? {} : { agentId: facts.agentId }),
      },
    })
    this.#lastRequest.set(facts.turnId, node.id)

    const task = this.#tasks.get(facts.turnId)
    if (task !== undefined) {
      this.#graph.addEdge({
        from: node.id,
        to: task,
        kind: 'caused-by',
        provenance: 'observed',
        basis: 'the engine gave this request the turn id minted by turn.start',
        at: facts.at,
      })
    }
    return node
  }

  /** Attach the reported usage to a request node, and record a stop error. */
  onRequestResult(facts: {
    requestNodeId: string
    turnId: string
    stopReason: string | null
    usage: {
      input_tokens: number
      output_tokens: number
      cache_read_input_tokens: number
      cache_creation_input_tokens: number
      model: string
    } | null
    at: number
  }): void {
    this.#events += 1
    const node = this.#graph.node(facts.requestNodeId)
    if (node !== undefined && node.data !== undefined) {
      node.data['stopReason'] = facts.stopReason
      if (facts.usage !== null) node.data['usage'] = facts.usage
    }

    // `refusal` and a context-window overflow are failures worth a node.
    if (facts.stopReason === 'refusal' || facts.stopReason === 'model_context_window_exceeded') {
      const error = this.#graph.addNode({
        kind: 'error',
        label: `request stopped: ${facts.stopReason}`,
        at: facts.at,
        turnId: facts.turnId,
        data: { stopReason: facts.stopReason },
      })
      this.#graph.addEdge({
        from: error.id,
        to: facts.requestNodeId,
        kind: 'caused-by',
        provenance: 'observed',
        basis: "the request's own stop reason",
        at: facts.at,
      })
    }
  }

  onTurnComplete(facts: {
    turnId: string
    answer: string
    durationMs: number
    isAborted: boolean
    at: number
  }): GraphNode | null {
    this.#events += 1
    const task = this.#tasks.get(facts.turnId)

    let node: GraphNode | null = null
    if (facts.answer.trim() !== '') {
      node = this.#graph.addNode({
        kind: 'output',
        label: firstLine(facts.answer),
        at: facts.at,
        turnId: facts.turnId,
        data: { answer: facts.answer, durationMs: facts.durationMs, isAborted: facts.isAborted },
      })
      if (task !== undefined) {
        this.#graph.addEdge({
          from: node.id,
          to: task,
          kind: 'generated-by',
          provenance: 'observed',
          basis: 'turn.complete carried this turn id',
          at: facts.at,
        })
      }
    }

    // Forget the turn's correlation state so the maps stay bounded.
    this.#lastRequest.delete(facts.turnId)
    this.#lastTool.delete(facts.turnId)
    return node
  }

  // --- tools --------------------------------------------------------------

  /**
   * Record a tool call and whatever it demonstrably touches.
   *
   * The tool→file and tool→url edges are observed, because the path or URL is
   * an argument of the call. The tool→request edge is inferred, because the
   * engine exposes no id linking a tool call to the request that produced it.
   */
  onToolCall(facts: ToolCallFacts): GraphNode {
    this.#events += 1
    const isTest = facts.tool === 'Bash' && TEST_COMMAND.test(str(facts.args, 'command') ?? '')

    const kind: NodeKind = isTest ? 'test' : 'tool'
    const label =
      facts.tool === 'Bash'
        ? `$ ${firstLine(str(facts.args, 'command') ?? '', 60)}`
        : `${facts.tool} ${shortPath(str(facts.args, 'file_path') ?? str(facts.args, 'path') ?? str(facts.args, 'url') ?? '')}`.trim()

    const node = this.#graph.addNode({
      kind,
      label,
      at: facts.at,
      ...(facts.turnId === undefined ? {} : { turnId: facts.turnId }),
      data: { tool: facts.tool, args: facts.args },
    })

    if (facts.turnId !== undefined) {
      this.#lastTool.set(facts.turnId, node.id)
      const request = this.#lastRequest.get(facts.turnId)
      if (request !== undefined) {
        this.#graph.addEdge({
          from: node.id,
          to: request,
          kind: 'caused-by',
          provenance: 'inferred',
          basis:
            'the most recent model request in this turn; a step result lists its tool calls as { name, input } with no id, so the exact request cannot be observed',
          at: facts.at,
        })
      }
    }

    this.#linkTouchedResources(node.id, facts)
    return node
  }

  #linkTouchedResources(toolNodeId: string, facts: ToolCallFacts): void {
    const relate = (kind: NodeKind, label: string, key: string, edge: EdgeKind, basis: string): string => {
      const resource = this.#graph.addNode({
        kind,
        label,
        at: facts.at,
        key,
        data: { kind, key },
      })
      this.#graph.addEdge({
        from: toolNodeId,
        to: resource.id,
        kind: edge,
        provenance: 'observed',
        basis,
        at: facts.at,
      })
      return resource.id
    }

    const filePath = str(facts.args, 'file_path') ?? str(facts.args, 'notebook_path')
    const searchPath = str(facts.args, 'path')
    const url = str(facts.args, 'url')

    if (WRITE_TOOLS.has(facts.tool) && filePath !== null) {
      const fileId = relate(
        'file',
        shortPath(filePath),
        `file:${filePath.replace(/\\/g, '/').toLowerCase()}`,
        'modifies',
        `${facts.tool} named this path in its arguments`,
      )

      /*
       * A write is also a change, which is what Time Machine and a diff view
       * want to enumerate.
       *
       * The change node links only to the tool call, NOT a second time to the
       * file. `tool --modifies--> file` above already states that, and a
       * second `change --modifies--> file` edge made every write count twice
       * wherever incoming `modifies` edges are totalled. The relationship is
       * still reachable in one more hop, change -> tool -> file.
       */
      const change = this.#graph.addNode({
        kind: 'change',
        label: `changed ${shortPath(filePath)}`,
        at: facts.at,
        ...(facts.turnId === undefined ? {} : { turnId: facts.turnId }),
        data: { tool: facts.tool, path: filePath, file: fileId },
      })
      this.#graph.addEdge({
        from: change.id,
        to: toolNodeId,
        kind: 'generated-by',
        provenance: 'observed',
        basis: 'this tool call performed the change',
        at: facts.at,
      })
      return
    }

    if (READ_TOOLS.has(facts.tool) && filePath !== null) {
      relate(
        'file',
        shortPath(filePath),
        `file:${filePath.replace(/\\/g, '/').toLowerCase()}`,
        'reads-from',
        `${facts.tool} named this path in its arguments`,
      )
      return
    }

    if (SEARCH_TOOLS.has(facts.tool) && searchPath !== null) {
      relate(
        'file',
        shortPath(searchPath),
        `file:${searchPath.replace(/\\/g, '/').toLowerCase()}`,
        'reads-from',
        `${facts.tool} searched this path`,
      )
      return
    }

    if (WEB_TOOLS.has(facts.tool)) {
      const target = url ?? str(facts.args, 'query')
      if (target !== null) {
        relate(
          url !== null ? 'url' : 'document',
          target,
          `${url !== null ? 'url' : 'query'}:${target.toLowerCase()}`,
          'references',
          `${facts.tool} named this in its arguments`,
        )
        return
      }
    }

    this.#ignored += 1
  }

  /** Record that a tool call failed or was refused. */
  onToolResult(facts: {
    toolNodeId: string
    tool: string
    isError: boolean
    denied: boolean
    message: string
    turnId?: string
    at: number
  }): void {
    this.#events += 1
    if (!facts.isError && !facts.denied) return

    const error = this.#graph.addNode({
      kind: 'error',
      label: facts.denied ? `refused: ${facts.tool}` : `failed: ${facts.tool}`,
      at: facts.at,
      ...(facts.turnId === undefined ? {} : { turnId: facts.turnId }),
      data: { tool: facts.tool, denied: facts.denied, message: facts.message },
    })
    this.#graph.addEdge({
      from: error.id,
      to: facts.toolNodeId,
      kind: 'caused-by',
      provenance: 'observed',
      basis: "the tool call's own result",
      at: facts.at,
    })
  }

  // --- decisions ----------------------------------------------------------

  /** Record a routing decision against the request it was made for. */
  onRoutingDecision(facts: {
    requestNodeId: string
    action: 'keep' | 'switch'
    fromModel: string
    toModel: string
    tier: string
    reason: string
    turnId: string
    at: number
  }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'decision',
      label:
        facts.action === 'switch'
          ? `route ${facts.fromModel} → ${facts.toModel}`
          : `keep ${facts.fromModel} (${facts.tier})`,
      at: facts.at,
      turnId: facts.turnId,
      data: { ...facts },
    })
    this.#graph.addEdge({
      from: facts.requestNodeId,
      to: node.id,
      kind: 'depends-on',
      provenance: 'observed',
      basis: 'NEXUS made this routing decision for this request',
      at: facts.at,
    })
    return node
  }

  /** Record a Guardian finding against the tool call it was raised on. */
  onGuardianFinding(facts: {
    toolNodeId: string
    rule: string
    severity: string
    message: string
    outcome: string
    turnId?: string
    at: number
  }): GraphNode {
    this.#events += 1
    const node = this.#graph.addNode({
      kind: 'decision',
      label: `guardian ${facts.severity}: ${facts.rule}`,
      at: facts.at,
      ...(facts.turnId === undefined ? {} : { turnId: facts.turnId }),
      data: { rule: facts.rule, severity: facts.severity, message: facts.message, outcome: facts.outcome },
    })
    this.#graph.addEdge({
      from: node.id,
      to: facts.toolNodeId,
      kind: 'references',
      provenance: 'observed',
      basis: 'Guardian raised this finding on this tool call',
      at: facts.at,
    })
    return node
  }

  /** The tool node most recently recorded for a turn, for result attachment. */
  lastToolNode(turnId: string | undefined): string | undefined {
    return turnId === undefined ? undefined : this.#lastTool.get(turnId)
  }

  /** The request node most recently recorded for a turn. */
  lastRequestNode(turnId: string): string | undefined {
    return this.#lastRequest.get(turnId)
  }
}
