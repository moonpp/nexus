/**
 * Neural Workspace tests: the graph model and the event collector.
 *
 * The provenance block is the one that matters most. The brief requires
 * inferred relationships to be labelled as inferred rather than presented as
 * observed facts, so those assertions are the module's contract.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Collector, shortPath } from '../src/modules/collector.ts'
import { SessionGraph, edgeLabel, type EdgeKind, type GraphOptions, type NodeKind } from '../src/modules/graph.ts'

const OPTS: GraphOptions = { maxNodes: 1000, storeContent: true, redactSecrets: true }

function graph(over: Partial<GraphOptions> = {}): SessionGraph {
  return new SessionGraph({ ...OPTS, ...over })
}

/** Build a small, realistic session. Returns the graph and the collector. */
function session(over: Partial<GraphOptions> = {}) {
  const g = graph(over)
  const c = new Collector(g)
  let t = 1000
  const at = () => (t += 10)

  c.onSessionStart({ cwd: 'D:/work/project', model: 'claude-sonnet-5', surface: 'terminal', at: at() })
  c.onPrompt({ text: 'Fix the parser and add a test', at: at(), changed: false, corrections: 0, applied: false })
  c.onTurnStart({ turnId: 'T1', text: 'Fix the parser and add a test', at: at() })
  const req = c.onRequest({ turnId: 'T1', index: 0, model: 'claude-sonnet-5', at: at() })
  const read = c.onToolCall({ tool: 'Read', args: { file_path: 'D:/work/project/src/parser.ts' }, turnId: 'T1', at: at() })
  const write = c.onToolCall({
    tool: 'Edit',
    args: { file_path: 'D:/work/project/src/parser.ts', new_string: 'const x = 1' },
    turnId: 'T1',
    at: at(),
  })
  const testRun = c.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'T1', at: at() })

  return { g, c, req, read, write, testRun, at }
}

// --- Provenance: the core honesty contract --------------------------------

test('a request is linked to its turn as OBSERVED', () => {
  const { g } = session()
  const edge = g.edges().find((e) => e.kind === 'caused-by' && g.node(e.from)?.kind === 'request')
  assert.ok(edge, 'request should have a caused-by edge')
  assert.equal(edge.provenance, 'observed')
  assert.match(edge.basis, /turn id/)
})

test('a tool call is linked to its request as INFERRED, with a stated basis', () => {
  const { g, read } = session()
  const edge = g.edges().find((e) => e.from === read.id && e.kind === 'caused-by')
  assert.ok(edge, 'tool should link to a request')
  assert.equal(edge.provenance, 'inferred', 'the engine exposes no tool_use_id on a step result')
  assert.match(edge.basis, /no id|cannot be observed/)
})

test('a turn is linked to its prompt as INFERRED even on an exact text match', () => {
  const { g } = session()
  const task = g.nodes().find((n) => n.kind === 'task')
  assert.ok(task)
  const edge = g.edges().find((e) => e.from === task.id && e.kind === 'caused-by')
  assert.ok(edge)
  assert.equal(edge.provenance, 'inferred')
  assert.match(edge.basis, /matches this prompt exactly/)
})

test('a file a tool names in its arguments is linked as OBSERVED', () => {
  const { g, write } = session()
  const edge = g.edges().find((e) => e.from === write.id && e.kind === 'modifies')
  assert.ok(edge, 'an Edit should record what it modifies')
  assert.equal(edge.provenance, 'observed')
  assert.equal(g.node(edge.to)?.kind, 'file')
})

test('an inferred edge cannot be created without a basis', () => {
  const g = graph()
  const a = g.addNode({ kind: 'file', label: 'a', at: 1 })
  const b = g.addNode({ kind: 'file', label: 'b', at: 2 })
  assert.throws(
    () => g.addEdge({ from: a.id, to: b.id, kind: 'depends-on', provenance: 'inferred', basis: '  ', at: 3 }),
    /needs a basis/,
  )
})

test('an observed statement upgrades a previously inferred edge', () => {
  const g = graph()
  const a = g.addNode({ kind: 'tool', label: 'a', at: 1 })
  const b = g.addNode({ kind: 'file', label: 'b', at: 2 })
  g.addEdge({ from: a.id, to: b.id, kind: 'modifies', provenance: 'inferred', basis: 'guessed', at: 3 })
  g.addEdge({ from: a.id, to: b.id, kind: 'modifies', provenance: 'observed', basis: 'the call named it', at: 4 })

  const edges = g.edges().filter((e) => e.from === a.id && e.to === b.id)
  assert.equal(edges.length, 1, 'the duplicate is collapsed, not added')
  assert.equal(edges[0]?.provenance, 'observed')
  assert.equal(edges[0]?.basis, 'the call named it')
})

test('stats separate observed from inferred', () => {
  const { g } = session()
  const stats = g.stats()
  assert.ok(stats.observedEdges > 0)
  assert.ok(stats.inferredEdges > 0)
  assert.equal(stats.observedEdges + stats.inferredEdges, stats.edges)
})

// --- Node identity --------------------------------------------------------

test('the same file reuses one node across reads and writes', () => {
  const { g } = session()
  const files = g.nodes().filter((n) => n.kind === 'file')
  assert.equal(files.length, 1, 'parser.ts is read and edited but is one node')
})

test('a path is matched case- and separator-insensitively', () => {
  const g = graph()
  const c = new Collector(g)
  c.onToolCall({ tool: 'Read', args: { file_path: 'D:/work/A.ts' }, at: 1 })
  c.onToolCall({ tool: 'Edit', args: { file_path: 'D:\\work\\a.ts' }, at: 2 })
  assert.equal(g.nodes().filter((n) => n.kind === 'file').length, 1)
})

test('a test command becomes a test node, not a plain tool node', () => {
  const { g, testRun } = session()
  assert.equal(g.node(testRun.id)?.kind, 'test')
})

test('an ordinary shell command stays a tool node', () => {
  const g = graph()
  const c = new Collector(g)
  const n = c.onToolCall({ tool: 'Bash', args: { command: 'git status' }, at: 1 })
  assert.equal(g.node(n.id)?.kind, 'tool')
})

// --- Secrets --------------------------------------------------------------

test('a secret in a tool argument never reaches the stored graph', () => {
  const g = graph()
  const c = new Collector(g)
  c.onToolCall({
    tool: 'Bash',
    args: { command: 'curl -H "Authorization: Bearer sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAA" https://x' },
    at: 1,
  })
  const serialised = JSON.stringify(g.toJSON())
  assert.doesNotMatch(serialised, /sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAA/, 'the key must not be stored')
  assert.match(serialised, /redacted/, 'it is replaced by a marker, not silently dropped')
  assert.ok(g.stats().redactions > 0, 'the redaction is counted')
})

test('storeContent false keeps content out of payloads AND labels', () => {
  const g = graph({ storeContent: false })
  const c = new Collector(g)
  c.onPrompt({ text: 'something private about the project', at: 1, changed: false, corrections: 0, applied: false })
  c.onTurnComplete({ turnId: 'T9', answer: 'a private answer about the project', durationMs: 1, isAborted: false, at: 2 })

  const serialised = JSON.stringify(g.toJSON())
  assert.doesNotMatch(serialised, /something private/, 'prompt text must not appear')
  assert.doesNotMatch(serialised, /a private answer/, 'answer text must not appear either')
  assert.equal(g.nodes()[0]?.data, undefined, 'no payload')
  assert.equal(g.nodes()[0]?.label, 'prompt (content not stored)', 'the label is metadata only')
})

test('storeContent false still keeps non-content labels, which are metadata', () => {
  const g = graph({ storeContent: false })
  const c = new Collector(g)
  c.onToolCall({ tool: 'Edit', args: { file_path: 'D:/work/project/src/a.ts' }, at: 1 })
  const labels = g.nodes().map((n) => n.label).join(' | ')
  assert.match(labels, /a\.ts/, 'a file path is metadata and stays useful')
})

test('redaction can be turned off', () => {
  const g = graph({ redactSecrets: false })
  const c = new Collector(g)
  c.onToolCall({ tool: 'Bash', args: { command: 'export K=sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBB' }, at: 1 })
  assert.equal(g.stats().redactions, 0)
})

// --- Bounds ---------------------------------------------------------------

test('the graph is bounded and evicts oldest first', () => {
  const g = graph({ maxNodes: 10 })
  for (let i = 0; i < 25; i += 1) g.addNode({ kind: 'file', label: `f${i}`, at: i })
  assert.equal(g.size, 10)
  assert.equal(g.stats().evictedNodes, 15)
  assert.equal(g.nodes()[0]?.label, 'f15', 'the oldest survivors are the most recent')
})

test('evicting a node removes its edges, leaving none dangling', () => {
  const g = graph({ maxNodes: 3 })
  const a = g.addNode({ kind: 'tool', label: 'a', at: 1 })
  const b = g.addNode({ kind: 'file', label: 'b', at: 2 })
  g.addEdge({ from: a.id, to: b.id, kind: 'modifies', provenance: 'observed', basis: 'x', at: 3 })
  assert.equal(g.edgeCount, 1)

  for (let i = 0; i < 5; i += 1) g.addNode({ kind: 'file', label: `extra${i}`, at: 10 + i })

  assert.equal(g.edgeCount, 0, 'the edge went with its endpoints')
  for (const edge of g.edges()) {
    assert.ok(g.node(edge.from), 'no dangling source')
    assert.ok(g.node(edge.to), 'no dangling target')
  }
})

test('lowering maxNodes at runtime evicts immediately', () => {
  const g = graph({ maxNodes: 100 })
  for (let i = 0; i < 50; i += 1) g.addNode({ kind: 'file', label: `f${i}`, at: i })
  g.configure({ ...OPTS, maxNodes: 5 })
  assert.equal(g.size, 5)
})

test('an edge to a missing node is refused rather than stored', () => {
  const g = graph()
  const a = g.addNode({ kind: 'file', label: 'a', at: 1 })
  assert.equal(g.addEdge({ from: a.id, to: 'nope', kind: 'modifies', provenance: 'observed', basis: 'x', at: 2 }), null)
  assert.equal(g.addEdge({ from: a.id, to: a.id, kind: 'modifies', provenance: 'observed', basis: 'x', at: 2 }), null)
})

// --- Queries --------------------------------------------------------------

test('detail returns a node with both directions of its relationships', () => {
  const { g, write } = session()
  const detail = g.detail(write.id)
  assert.ok(detail)
  assert.ok(detail.outgoing.length > 0, 'the edit modifies a file and caused-by a request')
  assert.ok(detail.incoming.length > 0, 'the change node points back at it')
})

test('trace walks the dependency chain to a given depth', () => {
  const { g } = session()
  const file = g.nodes().find((n) => n.kind === 'file')
  assert.ok(file)

  const shallow = g.trace(file.id, { depth: 1, direction: 'both' })
  const deep = g.trace(file.id, { depth: 4, direction: 'both' })
  assert.ok(deep.nodes.length > shallow.nodes.length, 'more depth reaches more of the session')
  assert.ok(deep.nodes.some((n) => n.kind === 'request'), 'the chain reaches the model request')
})

test('trace can exclude inferred edges, for an observed-only view', () => {
  const { g } = session()
  const file = g.nodes().find((n) => n.kind === 'file')
  assert.ok(file)

  const all = g.trace(file.id, { depth: 5, direction: 'both' })
  const observedOnly = g.trace(file.id, { depth: 5, direction: 'both', includeInferred: false })
  assert.ok(observedOnly.nodes.length < all.nodes.length, 'dropping inferred edges reaches fewer nodes')
  assert.ok(observedOnly.edges.every((e) => e.provenance === 'observed'))
})

test('trace terminates on a cycle', () => {
  const g = graph()
  const a = g.addNode({ kind: 'file', label: 'a', at: 1 })
  const b = g.addNode({ kind: 'file', label: 'b', at: 2 })
  g.addEdge({ from: a.id, to: b.id, kind: 'depends-on', provenance: 'observed', basis: 'x', at: 3 })
  g.addEdge({ from: b.id, to: a.id, kind: 'depends-on', provenance: 'observed', basis: 'x', at: 4 })

  const result = g.trace(a.id, { depth: 50, direction: 'both' })
  assert.equal(result.nodes.length, 2, 'each node is visited once')
})

test('trace of an unknown node is empty rather than throwing', () => {
  assert.deepEqual(graph().trace('nope', { depth: 3, direction: 'both' }), { nodes: [], edges: [] })
})

test('search filters by text, kind and turn', () => {
  const { g } = session()
  assert.ok(g.search({ text: 'parser' }).length > 0)
  assert.equal(g.search({ kinds: ['session'] }).length, 1)
  assert.ok(g.search({ turnId: 'T1' }).length > 0)
  assert.equal(g.search({ turnId: 'does-not-exist' }).length, 0)
  assert.equal(g.search({ text: 'parser', limit: 1 }).length, 1)
})

test('search is case-insensitive', () => {
  const { g } = session()
  assert.equal(g.search({ text: 'PARSER' }).length, g.search({ text: 'parser' }).length)
})

test('clusters group by turn, and session-level nodes by kind', () => {
  const { g } = session()
  const clusters = g.clusters()
  assert.ok(clusters.some((c) => c.key === 'turn:T1'))
  assert.ok(clusters.some((c) => c.key.startsWith('kind:')))
  const total = clusters.reduce((n, c) => n + c.nodeIds.length, 0)
  assert.equal(total, g.size, 'every node lands in exactly one cluster')
})

test('timeline is ordered by time', () => {
  const { g } = session()
  const times = g.timeline().map((t) => t.at)
  assert.deepEqual(times, [...times].sort((a, b) => a - b))
})

// --- Lifecycle ------------------------------------------------------------

test('a failed tool call produces an error node linked to it', () => {
  const { g, c, write, at } = session()
  c.onToolResult({
    toolNodeId: write.id,
    tool: 'Edit',
    isError: true,
    denied: false,
    message: 'file not found',
    turnId: 'T1',
    at: at(),
  })
  const error = g.nodes().find((n) => n.kind === 'error')
  assert.ok(error)
  const edge = g.edges().find((e) => e.from === error.id && e.to === write.id)
  assert.ok(edge)
  assert.equal(edge.provenance, 'observed')
})

test('a successful tool call produces no error node', () => {
  const { g, c, write, at } = session()
  c.onToolResult({ toolNodeId: write.id, tool: 'Edit', isError: false, denied: false, message: '', at: at() })
  assert.equal(g.nodes().filter((n) => n.kind === 'error').length, 0)
})

test('turn.complete records the answer as output generated by the task', () => {
  const { g, c, at } = session()
  c.onTurnComplete({ turnId: 'T1', answer: 'Fixed the parser.', durationMs: 1200, isAborted: false, at: at() })
  const output = g.nodes().find((n) => n.kind === 'output')
  assert.ok(output)
  const edge = g.edges().find((e) => e.from === output.id && e.kind === 'generated-by')
  assert.ok(edge)
  assert.equal(edge.provenance, 'observed')
})

test('an empty answer produces no output node', () => {
  const { g, c, at } = session()
  c.onTurnComplete({ turnId: 'T1', answer: '   ', durationMs: 10, isAborted: true, at: at() })
  assert.equal(g.nodes().filter((n) => n.kind === 'output').length, 0)
})

test('a routing decision is attached to the request it was made for', () => {
  const { g, c, req, at } = session()
  c.onRoutingDecision({
    requestNodeId: req.id,
    action: 'switch',
    fromModel: 'claude-sonnet-5',
    toModel: 'haiku',
    tier: 'light',
    reason: 'simple request',
    turnId: 'T1',
    at: at(),
  })
  const decision = g.nodes().find((n) => n.kind === 'decision')
  assert.ok(decision)
  const edge = g.edges().find((e) => e.from === req.id && e.to === decision.id)
  assert.ok(edge)
  assert.equal(edge.kind, 'depends-on')
  assert.equal(edge.provenance, 'observed')
})

test('a guardian finding is attached to the tool call it was raised on', () => {
  const { g, c, write, at } = session()
  c.onGuardianFinding({
    toolNodeId: write.id,
    rule: 'sensitive-path',
    severity: 'warn',
    message: 'touches a credential file',
    outcome: 'asked',
    turnId: 'T1',
    at: at(),
  })
  const decision = g.nodes().find((n) => n.kind === 'decision')
  assert.ok(decision)
  assert.ok(g.edges().some((e) => e.from === decision.id && e.to === write.id && e.kind === 'references'))
})

test('collector state is forgotten when a turn completes, so maps stay bounded', () => {
  const { c, at } = session()
  assert.ok(c.lastRequestNode('T1'))
  c.onTurnComplete({ turnId: 'T1', answer: 'done', durationMs: 5, isAborted: false, at: at() })
  assert.equal(c.lastRequestNode('T1'), undefined)
})

test('reset clears correlation state', () => {
  const { c } = session()
  c.reset()
  assert.equal(c.lastRequestNode('T1'), undefined)
  assert.equal(c.stats().events, 0)
})

// --- Serialisation --------------------------------------------------------

test('toJSON round-trips through JSON without loss of structure', () => {
  const { g } = session()
  const json = JSON.parse(JSON.stringify(g.toJSON()))
  assert.equal(json.version, 1)
  assert.equal(json.nodes.length, g.size)
  assert.equal(json.edges.length, g.edgeCount)
  assert.equal(json.stats.observedEdges + json.stats.inferredEdges, g.edgeCount)
  for (const edge of json.edges) {
    assert.ok(edge.provenance === 'observed' || edge.provenance === 'inferred')
    assert.equal(typeof edge.basis, 'string')
  }
})

test('clear empties everything', () => {
  const { g } = session()
  g.clear()
  assert.equal(g.size, 0)
  assert.equal(g.edgeCount, 0)
  assert.equal(g.stats().redactions, 0)
})

// --- Helpers --------------------------------------------------------------

test('shortPath keeps the identifying tail', () => {
  assert.equal(shortPath('D:/a/b/c/d/e.ts'), '…/c/d/e.ts')
  assert.equal(shortPath('src/a.ts'), 'src/a.ts')
  assert.equal(shortPath('D:\\a\\b\\c\\d.ts'), '…/b/c/d.ts')
})

test('every edge kind has a label', () => {
  const kinds: EdgeKind[] = [
    'caused-by', 'reads-from', 'modifies', 'depends-on',
    'supports', 'contradicts', 'generated-by', 'tested-by', 'references',
  ]
  for (const k of kinds) assert.ok(edgeLabel(k).length > 0)
})

// --- storeContent: false must leak nothing, whatever the kind ------------

test('CONTENT_KINDS are withheld when content is off', () => {
  // The enumerated half: every kind declared content-bearing must be withheld.
  const SECRET = 'ZEBRAFISH-MARKER-9177'
  const contentKinds: NodeKind[] = ['prompt', 'task', 'output', 'claim', 'evidence', 'document']

  const g = new SessionGraph({ maxNodes: 100, storeContent: false, redactSecrets: false })
  for (const kind of contentKinds) {
    g.addNode({ kind, label: SECRET, at: 1, data: { text: SECRET } })
  }

  assert.ok(!JSON.stringify(g.toJSON()).includes(SECRET))
})

test('no node derived from a session carries its text when content is off', () => {
  /*
   * The property that actually matters, tested where labels are *derived*
   * rather than passed in.
   *
   * A graph-level check cannot express this: a `file` node's label is a path
   * the caller supplied and keeping it is correct, while a `task` node's
   * label is the prompt's first line and keeping it is a leak. Only the
   * collector knows which is which, so the contract is tested by driving the
   * collector with a known phrase and asserting it survives nowhere.
   *
   * This is what caught the real defect: the `prompt` node was withheld and
   * the `task` node beside it carried the same first line verbatim.
   */
  const SECRET = 'ZEBRAFISH-MARKER-9177'
  const ANSWER = 'QUOKKA-ANSWER-4242'
  const g = new SessionGraph({ maxNodes: 200, storeContent: false, redactSecrets: false })
  const c = new Collector(g)

  c.onSessionStart({ cwd: '/work/project', model: 'claude-opus-5', surface: 'terminal', at: 1 })
  c.onPrompt({ text: `please fix ${SECRET} in the parser`, at: 2, turnId: 'T1', changed: false, corrections: 0, applied: false })
  c.onTurnStart({ turnId: 'T1', text: `please fix ${SECRET} in the parser`, at: 3 })
  c.onRequest({ turnId: 'T1', index: 0, model: 'claude-opus-5', at: 4 })
  c.onToolCall({ tool: 'Read', args: { file_path: '/work/project/src/parser.ts' }, turnId: 'T1', at: 5 })
  c.onTurnComplete({ turnId: 'T1', answer: `I fixed ${ANSWER} for you`, durationMs: 10, isAborted: false, at: 6 })

  const serialised = JSON.stringify(g.toJSON())
  assert.ok(!serialised.includes(SECRET), `the prompt text leaked: ${leakingKinds(g, SECRET).join(', ')}`)
  assert.ok(!serialised.includes(ANSWER), `the answer text leaked: ${leakingKinds(g, ANSWER).join(', ')}`)

  // And the metadata the journal exists to keep is still there.
  assert.ok(serialised.includes('parser.ts'), 'a file path is metadata and must survive')
  assert.ok(serialised.includes('claude-opus-5'), 'the model is metadata and must survive')
})

/** Which node kinds carry `phrase`, for a failure message worth reading. */
function leakingKinds(graph: SessionGraph, phrase: string): string[] {
  return graph
    .nodes()
    .filter((n) => n.label.includes(phrase) || JSON.stringify(n.data ?? {}).includes(phrase))
    .map((n) => n.kind)
}

test('a withheld task node still carries its turn, so it is identifiable', () => {
  const g = new SessionGraph({ maxNodes: 10, storeContent: false, redactSecrets: false })
  const node = g.addNode({ kind: 'task', label: 'the user prompt text', at: 1, turnId: 'T1' })

  assert.match(node.label, /content not stored/)
  assert.equal(node.turnId, 'T1', 'identity survives; only the text is withheld')
})

test('with content on, a task keeps its label', () => {
  const g = new SessionGraph({ maxNodes: 10, storeContent: true, redactSecrets: false })
  const node = g.addNode({ kind: 'task', label: 'the user prompt text', at: 1 })
  assert.equal(node.label, 'the user prompt text')
})

test('metadata kinds keep their labels when content is off', () => {
  // The other half of the contract: turning content off must not blind the
  // journal to model ids, paths and tool names.
  const g = new SessionGraph({ maxNodes: 20, storeContent: false, redactSecrets: false })
  const file = g.addNode({ kind: 'file', label: 'src/parser.ts', at: 1 })
  const tool = g.addNode({ kind: 'tool', label: 'Read src/parser.ts', at: 1 })
  const request = g.addNode({ kind: 'request', label: 'step 0 → claude-opus-5', at: 1 })
  const decision = g.addNode({ kind: 'decision', label: 'keep claude-opus-5 (advanced)', at: 1 })

  assert.equal(file.label, 'src/parser.ts')
  assert.equal(tool.label, 'Read src/parser.ts')
  assert.equal(request.label, 'step 0 → claude-opus-5')
  assert.equal(decision.label, 'keep claude-opus-5 (advanced)')
})
