/**
 * Context Navigator tests.
 *
 * The most important assertion in this file is the negative one: the Navigator
 * never injects anything into a prompt. The brief forbids it, because changing
 * the prompt prefix on every turn forfeits the prompt cache.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import {
  addCheckpoint,
  checkpoint,
  contextHealth,
  digest,
  fileIndex,
  parseCheckpoints,
  renderContext,
  renderRecall,
  salientNodes,
  type Checkpoint,
} from '../src/modules/navigator.ts'

const NOW = 1_700_000_000_000

/** A graph with two turns touching three files. */
function built(): SessionGraph {
  const graph = new SessionGraph({ maxNodes: 500, storeContent: true, redactSecrets: false })
  const c = new Collector(graph)
  let t = NOW - 120_000
  const at = () => (t += 1000)

  c.onSessionStart({ cwd: '/work/p', model: 'claude-sonnet-5', surface: 'terminal', at: at() })

  c.onPrompt({ text: 'fix the parser', at: at(), changed: false, corrections: 0, applied: false })
  c.onTurnStart({ turnId: 'T1', text: 'fix the parser', at: at() })
  c.onRequest({ turnId: 'T1', index: 0, model: 'claude-sonnet-5', at: at() })
  c.onToolCall({ tool: 'Read', args: { file_path: '/work/p/src/parser.ts' }, turnId: 'T1', at: at() })
  c.onToolCall({ tool: 'Edit', args: { file_path: '/work/p/src/parser.ts', new_string: 'x' }, turnId: 'T1', at: at() })
  c.onToolCall({ tool: 'Read', args: { file_path: '/work/p/src/lexer.ts' }, turnId: 'T1', at: at() })
  c.onTurnComplete({ turnId: 'T1', answer: 'fixed', durationMs: 10, isAborted: false, at: at() })

  c.onPrompt({ text: 'now add a test', at: at(), changed: false, corrections: 0, applied: false })
  c.onTurnStart({ turnId: 'T2', text: 'now add a test', at: at() })
  c.onRequest({ turnId: 'T2', index: 0, model: 'claude-sonnet-5', at: at() })
  const run = c.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'T2', at: at() })
  c.onToolResult({ toolNodeId: run.id, tool: 'Bash', isError: true, denied: false, message: 'boom', turnId: 'T2', at: at() })
  c.onToolCall({ tool: 'Write', args: { file_path: '/work/p/test/parser.test.ts', content: 'y' }, turnId: 'T2', at: at() })

  return graph
}

// --- The prohibition ------------------------------------------------------

test('the Navigator never hooks a prompt event', () => {
  // A static check on the hooks module: no prompt.context, prompt.compose or
  // prompt.section hook exists anywhere in NEXUS. Injecting a summary on every
  // turn would change the prompt prefix and forfeit the prompt cache.
  // `import.meta.dirname` rather than `new URL(...)`: the mod source compiles
  // with `lib: ["ES2023"]` and no DOM, so the global `URL` and Node's own
  // disagree and `readFileSync` rejects one of them.
  const register = readFileSync(join(import.meta.dirname, '..', 'hooks', 'register.ts'), 'utf8')
  for (const event of ['prompt.context', 'prompt.compose', 'prompt.section', 'prompt.attachment']) {
    assert.ok(
      !register.includes(`on('${event}'`),
      `NEXUS must not hook ${event}: it would rewrite what every request carries`,
    )
  }
})

test('the context report says it does not inject', () => {
  const graph = built()
  const out = renderContext({
    health: contextHealth(0.3),
    digest: digest(graph),
    files: fileIndex(graph),
    checkpoints: [],
  })
  assert.match(out, /never adds this to a prompt by itself/)
  assert.match(out, /forfeit the prompt\s+cache/)
})

test('recall states that Claude has not read it', () => {
  const graph = built()
  const point = checkpoint(graph, { label: 'x', root: '/work/p', model: 'm', at: NOW })
  assert.match(renderRecall(point), /Claude has not read it/)
})

// --- Context health -------------------------------------------------------

test('context health reports unknown rather than estimating', () => {
  const health = contextHealth(null)
  assert.equal(health.status, 'unknown')
  assert.equal(health.fill, null)
  assert.equal(health.advice, null)
  assert.match(health.message, /reports no context-window figure/)
})

test('context health escalates through the bands', () => {
  assert.equal(contextHealth(0.1).status, 'healthy')
  assert.equal(contextHealth(0.6).status, 'filling')
  assert.equal(contextHealth(0.8).status, 'tight')
  assert.equal(contextHealth(0.95).status, 'critical')
})

test('only the upper bands give advice', () => {
  assert.equal(contextHealth(0.1).advice, null)
  assert.equal(contextHealth(0.6).advice, null)
  assert.match(contextHealth(0.8).advice ?? '', /checkpoint/)
  assert.match(contextHealth(0.95).advice ?? '', /Save a checkpoint now/)
})

test('context health reports a whole percentage', () => {
  assert.match(contextHealth(0.333).message, /33% full/)
})

// --- File index -----------------------------------------------------------

test('the file index counts reads and writes separately', () => {
  const index = fileIndex(built())
  const parser = index.find((f) => f.label.includes('parser.ts') && !f.label.includes('test'))
  assert.ok(parser)
  assert.equal(parser.reads, 1)
  assert.equal(parser.writes, 1)
})

test('the file index ranks the most active file first', () => {
  const index = fileIndex(built())
  assert.ok(index.length >= 3)
  const first = index[0]
  assert.ok(first)
  assert.ok(first.reads + first.writes >= (index[1]?.reads ?? 0) + (index[1]?.writes ?? 0))
})

test('co-occurrence is recorded but labelled as an inference', () => {
  const index = fileIndex(built())
  const parser = index.find((f) => f.label.includes('src/parser.ts'))
  assert.ok(parser)
  assert.ok(
    parser.relatedLabels.some((l) => l.includes('lexer.ts')),
    'parser.ts and lexer.ts were touched in the same turn',
  )

  const out = renderContext({
    health: contextHealth(0.2),
    digest: digest(built()),
    files: index,
    checkpoints: [],
  })
  assert.match(out, /co-occurrence, which is an inference/)
  assert.match(out, /not a dependency relationship/)
})

test('a file touched in a different turn is not related', () => {
  const index = fileIndex(built())
  const newTest = index.find((f) => f.label.includes('parser.test.ts'))
  assert.ok(newTest)
  assert.ok(
    !newTest.relatedLabels.some((l) => l.includes('lexer.ts')),
    'lexer.ts was only touched in the first turn',
  )
})

test('the file index is empty for an empty graph, not an error', () => {
  assert.deepEqual(fileIndex(new SessionGraph({ maxNodes: 10, storeContent: true, redactSecrets: false })), [])
})

// --- Digest ---------------------------------------------------------------

test('the digest counts what the graph observed', () => {
  const d = digest(built())
  assert.equal(d.counts.prompts, 2)
  assert.equal(d.counts.turns, 2)
  assert.equal(d.counts.requests, 2)
  assert.equal(d.counts.tests, 1)
  assert.equal(d.counts.errors, 1)
  assert.equal(d.counts.changes, 2, 'the Edit and the Write')
})

test('the digest separates files written from files only read', () => {
  const d = digest(built())
  assert.ok(d.filesChanged.some((f) => f.includes('src/parser.ts')))
  assert.ok(d.filesRead.some((f) => f.includes('lexer.ts')))
  assert.ok(!d.filesChanged.some((f) => f.includes('lexer.ts')), 'lexer.ts was never written')
})

test('the digest records the activity span', () => {
  const d = digest(built())
  assert.ok(d.span)
  assert.ok(d.span.to > d.span.from)
})

test('an empty graph digests to zeroes and a null span', () => {
  const d = digest(new SessionGraph({ maxNodes: 10, storeContent: true, redactSecrets: false }))
  assert.equal(d.counts.prompts, 0)
  assert.equal(d.span, null)
  assert.deepEqual(d.filesChanged, [])
})

// --- Checkpoints ----------------------------------------------------------

test('a checkpoint captures the digest and the file index', () => {
  const point = checkpoint(built(), { label: 'before the refactor', root: '/work/p', model: 'claude-sonnet-5', at: NOW })
  assert.equal(point.version, 1)
  assert.equal(point.label, 'before the refactor')
  assert.equal(point.digest.counts.changes, 2)
  assert.ok(point.files.length >= 3)
  assert.ok(point.graphSize > 0)
})

test('a checkpoint with no label gets a timestamped one', () => {
  const point = checkpoint(built(), { label: '   ', root: '/work/p', model: 'm', at: NOW })
  assert.match(point.label, /^checkpoint at \d{4}-/)
})

test('a checkpoint holds no prompt or answer text', () => {
  const graph = new SessionGraph({ maxNodes: 100, storeContent: true, redactSecrets: false })
  const c = new Collector(graph)
  c.onPrompt({ text: 'something confidential about the business', at: NOW, changed: false, corrections: 0, applied: false })
  c.onTurnStart({ turnId: 'T', text: 'something confidential about the business', at: NOW })
  c.onTurnComplete({ turnId: 'T', answer: 'a confidential answer', durationMs: 1, isAborted: false, at: NOW })

  const serialised = JSON.stringify(checkpoint(graph, { label: 'x', root: '/w', model: 'm', at: NOW }))
  assert.doesNotMatch(serialised, /something confidential/, 'a persisted checkpoint is a digest, not a transcript')
  assert.doesNotMatch(serialised, /a confidential answer/)
})

test('checkpoint history is bounded, oldest dropped first', () => {
  let history: Checkpoint[] = []
  for (let i = 0; i < 30; i += 1) {
    history = addCheckpoint(history, checkpoint(built(), { label: `c${i}`, root: '/w', model: 'm', at: NOW + i }), 20)
  }
  assert.equal(history.length, 20)
  assert.equal(history[0]?.label, 'c10')
  assert.equal(history[19]?.label, 'c29')
})

test('parseCheckpoints drops anything malformed rather than throwing', () => {
  const good = checkpoint(built(), { label: 'ok', root: '/w', model: 'm', at: NOW })
  assert.equal(parseCheckpoints([good]).length, 1)
  assert.deepEqual(parseCheckpoints(null), [])
  assert.deepEqual(parseCheckpoints('nonsense'), [])
  assert.deepEqual(parseCheckpoints([{ version: 99 }]), [])
  assert.deepEqual(parseCheckpoints([{ version: 1, label: 'x' }]), [], 'missing `at`')
  assert.equal(parseCheckpoints([good, { nope: true }]).length, 1)
})

// --- Rendering ------------------------------------------------------------

test('recall with no checkpoint says how to make one', () => {
  assert.match(renderRecall(null), /no checkpoint saved/)
  assert.match(renderRecall(null), /\/nexus checkpoint/)
})

test('recall reports the files and errors from the checkpoint', () => {
  const point = checkpoint(built(), { label: 'x', root: '/work/p', model: 'claude-sonnet-5', at: NOW })
  const out = renderRecall(point)
  assert.match(out, /files changed/)
  assert.match(out, /parser\.ts/)
  assert.match(out, /errors at the time/)
})

test('the context report lists saved checkpoints', () => {
  const point = checkpoint(built(), { label: 'milestone', root: '/w', model: 'm', at: NOW })
  const out = renderContext({
    health: contextHealth(0.4),
    digest: digest(built()),
    files: fileIndex(built()),
    checkpoints: [point],
  })
  assert.match(out, /checkpoints \(1\)/)
  assert.match(out, /milestone/)
  assert.match(out, /\/nexus recall/)
})

test('salientNodes keeps decisions, errors and changes', () => {
  const nodes = salientNodes(built())
  assert.ok(nodes.length > 0)
  for (const node of nodes) {
    assert.ok(['decision', 'error', 'change'].includes(node.kind))
  }
})
