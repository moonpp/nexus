/**
 * Research Verifier tests.
 *
 * The critical assertions here are the ones about fabrication: the verifier
 * must never cite a source the session did not read, and must never create a
 * `supports` edge to a node that does not exist.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import {
  recordProvenance,
  renderProvenance,
  sentences,
  sourcesRead,
  summariseProvenance,
  verify,
} from '../src/modules/verifier.ts'

const NOW = 1_700_000_000_000

interface Opts {
  readFiles?: string[]
  wroteFiles?: string[]
  urls?: string[]
  ranTest?: boolean
  testFailed?: boolean
}

function graphFor(options: Opts = {}): SessionGraph {
  const graph = new SessionGraph({ maxNodes: 500, storeContent: true, redactSecrets: false })
  const c = new Collector(graph)
  let t = NOW - 60_000
  const at = () => (t += 100)

  c.onSessionStart({ cwd: '/work/p', model: 'm', surface: 'terminal', at: at() })
  c.onTurnStart({ turnId: 'T', text: 'research it', at: at() })
  c.onRequest({ turnId: 'T', index: 0, model: 'm', at: at() })

  for (const path of options.readFiles ?? []) {
    c.onToolCall({ tool: 'Read', args: { file_path: path }, turnId: 'T', at: at() })
  }
  for (const path of options.wroteFiles ?? []) {
    c.onToolCall({ tool: 'Write', args: { file_path: path, content: 'x' }, turnId: 'T', at: at() })
  }
  for (const url of options.urls ?? []) {
    c.onToolCall({ tool: 'WebFetch', args: { url }, turnId: 'T', at: at() })
  }
  if (options.ranTest === true) {
    const node = c.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'T', at: at() })
    if (options.testFailed === true) {
      c.onToolResult({
        toolNodeId: node.id,
        tool: 'Bash',
        isError: true,
        denied: false,
        message: 'failing',
        turnId: 'T',
        at: at(),
      })
    }
  }

  return graph
}

function run(answer: string, options: Opts = {}) {
  return verify({ answer, graph: graphFor(options) })
}

// --- Never fabricate ------------------------------------------------------

test('a claim naming an unread file is unsupported, and nothing is cited', () => {
  const report = run('The retry limit is defined in config.ts as three attempts.')
  const claim = report.claims[0]
  assert.ok(claim)
  assert.equal(claim.classification, 'unsupported')
  assert.deepEqual(claim.evidence, [], 'no citation may be produced for an unread source')
  assert.deepEqual(claim.missingSources, ['config.ts'])
  assert.match(claim.reason, /never read/)
})

test('a claim naming a read file gets a citation to that exact node', () => {
  const graph = graphFor({ readFiles: ['/work/p/src/config.ts'] })
  const report = verify({ answer: 'The retry limit is defined in config.ts as three attempts.', graph })

  const claim = report.claims[0]
  assert.ok(claim)
  assert.equal(claim.classification, 'direct-evidence')
  assert.equal(claim.evidence.length, 1)

  // The citation must point at a node that really exists in the graph.
  const cited = graph.node(claim.evidence[0]!.nodeId)
  assert.ok(cited, 'the cited node id resolves in the graph')
  assert.equal(cited.kind, 'file')
  assert.match(claim.evidence[0]!.location ?? '', /config\.ts/)
})

test('a file that was written but never read is not evidence about its contents', () => {
  const report = run('The retry limit is defined in config.ts as three attempts.', {
    wroteFiles: ['/work/p/src/config.ts'],
  })
  assert.equal(report.claims[0]?.classification, 'unsupported')
  assert.deepEqual(report.claims[0]?.evidence, [])
})

test('sourcesRead includes read files and URLs, not written-only files', () => {
  const read = sourcesRead(
    graphFor({
      readFiles: ['/work/p/a.ts'],
      wroteFiles: ['/work/p/b.ts'],
      urls: ['https://example.com/spec'],
    }),
  )
  const labels = read.map((n) => n.label).join(' ')
  assert.match(labels, /a\.ts/)
  assert.match(labels, /example\.com/)
  assert.doesNotMatch(labels, /b\.ts/, 'a file only written is not a source')
})

test('recordProvenance only creates edges to existing nodes', () => {
  const graph = graphFor({ readFiles: ['/work/p/src/config.ts'] })
  const report = verify({ answer: 'The retry limit is defined in config.ts as three attempts.', graph })
  const result = recordProvenance(graph, report, { at: NOW, turnId: 'T' })

  assert.equal(result.claimNodes, 1)
  assert.equal(result.edges, 1)
  for (const edge of graph.edges()) {
    assert.ok(graph.node(edge.from), 'no edge from a missing node')
    assert.ok(graph.node(edge.to), 'no edge to a missing node')
  }
})

test('recordProvenance writes no node for an unsupported claim', () => {
  const graph = graphFor()
  const report = verify({ answer: 'The retry limit is defined in config.ts as three attempts.', graph })
  const result = recordProvenance(graph, report, { at: NOW })
  assert.equal(result.claimNodes, 0, 'an unsupported assertion earns no citation in the graph')
  assert.equal(graph.search({ kinds: ['claim'] }).length, 0)
})

test('a claim-to-source link is marked inferred, because it is a text match', () => {
  const graph = graphFor({ readFiles: ['/work/p/src/config.ts'] })
  const report = verify({ answer: 'The retry limit is defined in config.ts as three attempts.', graph })
  recordProvenance(graph, report, { at: NOW })

  const supports = graph.edges().filter((e) => e.kind === 'supports')
  assert.equal(supports.length, 1)
  assert.equal(supports[0]?.provenance, 'inferred', 'the source is observed; the link to a sentence is not')
  assert.ok((supports[0]?.basis ?? '').length > 0)
})

// --- The four categories --------------------------------------------------

test('a claim naming no source, in a session that read something, is derived', () => {
  const report = run('The retry behaviour is exponential with a cap at thirty seconds.', {
    readFiles: ['/work/p/src/upload.ts'],
  })
  const claim = report.claims[0]
  assert.ok(claim)
  assert.equal(claim.classification, 'derived')
  assert.match(claim.reason, /cannot confirm/)
})

test('a claim naming no source, in a session that read nothing, is unsupported', () => {
  const report = run('The retry behaviour is exponential with a cap at thirty seconds.')
  assert.equal(report.claims[0]?.classification, 'unsupported')
  assert.match(report.claims[0]?.reason ?? '', /read nothing/)
})

test('a test claim contradicted by an observed failure is marked contradicted', () => {
  const report = run('All tests pass and the behaviour is now correct.', { ranTest: true, testFailed: true })
  const claim = report.claims.find((c) => c.classification === 'contradicted')
  assert.ok(claim)
  assert.ok(claim.evidence.some((e) => e.relation === 'contradicts'))
  assert.match(claim.evidence[0]?.basis ?? '', /reported an error/)
})

test('a test claim backed by a clean run is direct evidence', () => {
  const report = run('All tests pass and the suite is green.', { ranTest: true })
  const claim = report.claims[0]
  assert.ok(claim)
  assert.equal(claim.classification, 'direct-evidence')
  assert.ok(claim.evidence.some((e) => e.relation === 'supports'))
})

test('a test claim with no observed run names the gap', () => {
  const report = run('All tests pass and the suite is green.')
  const claim = report.claims[0]
  assert.ok(claim)
  assert.equal(claim.classification, 'unsupported')
  assert.ok(claim.missingSources.includes('a test run'))
})

test('a URL the session fetched is citable', () => {
  const report = run('According to https://example.com/spec the limit is three.', {
    urls: ['https://example.com/spec'],
  })
  assert.equal(report.claims[0]?.classification, 'direct-evidence')
})

test('a URL the session never fetched is not citable', () => {
  const report = run('According to https://example.com/spec the limit is three.')
  assert.equal(report.claims[0]?.classification, 'unsupported')
  assert.ok(report.claims[0]?.missingSources.some((m) => m.includes('example.com')))
})

// --- What counts as a claim ----------------------------------------------

test('narration of work done is not treated as a research claim', () => {
  const report = run('I updated the parser and ran the tests afterwards to be sure.')
  assert.equal(report.empty, true, 'that is work description, which /nexus critic handles')
})

test('text inside a code fence is never a claim', () => {
  const report = run('Here is the config:\n\n```\nThe limit is defined in config.ts as three\n```\n')
  assert.equal(report.empty, true)
})

test('a short fragment is not a claim', () => {
  assert.equal(run('It is fine.').empty, true)
})

test('sentences splits on terminators and newlines, dropping fragments', () => {
  const out = sentences('The first claim is long enough to count. Short. The second claim is also long enough.')
  assert.equal(out.length, 2)
})

test('an empty answer produces an empty report', () => {
  const report = run('')
  assert.equal(report.empty, true)
  assert.equal(report.claims.length, 0)
})

test('counts always sum to the number of claims', () => {
  const report = run(
    'The limit is defined in config.ts as three. All tests pass. The behaviour is exponential with a cap.',
    { readFiles: ['/work/p/src/config.ts'] },
  )
  const sum = Object.values(report.counts).reduce((a, b) => a + b, 0)
  assert.equal(sum, report.claims.length)
})

// --- Reporting ------------------------------------------------------------

test('the report states that NEXUS cannot cite what it did not see', () => {
  const out = renderProvenance(run('The limit is defined in config.ts as three.'))
  assert.match(out, /cannot cite a source it did not see/)
  assert.match(out, /heuristic/)
})

test('the report lists contradictions before supported claims', () => {
  const out = renderProvenance(
    run('All tests pass. The limit is defined in config.ts as three.', {
      readFiles: ['/work/p/src/config.ts'],
      ranTest: true,
      testFailed: true,
    }),
  )
  assert.ok(out.indexOf('contradicted') < out.indexOf('direct-evidence'), 'worst first')
})

test('the report explains what a claim is when there are none', () => {
  const out = renderProvenance(run('I updated the parser.'))
  assert.match(out, /no checkable factual claims/)
  assert.match(out, /nexus critic/)
})

test('the report says so when nothing was read', () => {
  const out = renderProvenance(run('The limit is three and the behaviour is correct.'))
  assert.match(out, /read no files or URLs/)
})

test('summariseProvenance is one line and counts the problems', () => {
  const clean = summariseProvenance(run('All tests pass.', { ranTest: true }))
  assert.ok(!clean.includes('\n'))
  assert.match(clean, /all supported or derived/)

  const dirty = summariseProvenance(run('All tests pass.', { ranTest: true, testFailed: true }))
  assert.match(dirty, /1 of 1 claim\(s\) unsupported or contradicted/)
})
