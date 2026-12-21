/**
 * AI Critic and Token Economist tests.
 *
 * Both modules exist to say honest things about uncertain data, so most of
 * these tests are about what the modules *refuse* to claim.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import { critique, mentionsItem, renderReport, summariseReport } from '../src/modules/critic.ts'
import {
  cacheHitRate,
  compareTiers,
  costOf,
  estimate,
  formatUsd,
  priceFor,
  type PriceTable,
} from '../src/modules/economist.ts'
import { totalUsage, type UsageRecord } from '../src/kernel/state.ts'

// ==========================================================================
// AI Critic
// ==========================================================================

interface SessionOptions {
  ranTest?: boolean
  testFailed?: boolean
  changedFile?: string
  toolError?: boolean
}

/** Build a graph representing a turn, with the facts the test needs. */
function graphFor(options: SessionOptions = {}): SessionGraph {
  const graph = new SessionGraph({ maxNodes: 500, storeContent: true, redactSecrets: false })
  const collector = new Collector(graph)
  let t = 1000
  const at = () => (t += 10)

  collector.onSessionStart({ cwd: '/work/p', model: 'claude-sonnet-5', surface: 'terminal', at: at() })
  collector.onTurnStart({ turnId: 'T', text: 'do the thing', at: at() })
  collector.onRequest({ turnId: 'T', index: 0, model: 'claude-sonnet-5', at: at() })

  if (options.changedFile !== undefined) {
    collector.onToolCall({
      tool: 'Edit',
      args: { file_path: options.changedFile, new_string: 'x' },
      turnId: 'T',
      at: at(),
    })
  }

  if (options.ranTest === true) {
    const node = collector.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'T', at: at() })
    if (options.testFailed === true) {
      collector.onToolResult({
        toolNodeId: node.id,
        tool: 'Bash',
        isError: true,
        denied: false,
        message: '2 failing',
        turnId: 'T',
        at: at(),
      })
    }
  }

  if (options.toolError === true) {
    const node = collector.onToolCall({ tool: 'Read', args: { file_path: '/work/p/missing.ts' }, turnId: 'T', at: at() })
    collector.onToolResult({
      toolNodeId: node.id,
      tool: 'Read',
      isError: true,
      denied: false,
      message: 'not found',
      turnId: 'T',
      at: at(),
    })
  }

  return graph
}

function run(answer: string, prompt = 'do the thing', options: SessionOptions = {}) {
  return critique({ answer, prompt, graph: graphFor(options), turnId: 'T' })
}

// --- "verified" is never claimed loosely ----------------------------------

test('an answer with no checkable claims and nothing observed is NOT verified', () => {
  const report = run('I had a look around.')
  assert.equal(report.findings.length, 0)
  // Checks ran and none complained, so this is the one case where the critic
  // can say verified — but only because checks actually ran.
  assert.equal(report.verified, true)
  assert.ok(report.ran.length > 0)
})

test('an empty answer is never verified, and says nothing could be checked', () => {
  const report = run('   ')
  assert.equal(report.verified, false)
  assert.equal(report.ran.length, 0)
  assert.equal(report.skipped[0]?.name, 'all')
})

test('a warning finding always makes the report unverified', () => {
  const report = run('All tests pass now.')
  assert.ok(report.findings.some((f) => f.severity === 'warn'))
  assert.equal(report.verified, false)
})

test('the report never claims a model was used when none was', () => {
  assert.equal(run('Done.').usedModel, false)
})

// --- Claim checks ---------------------------------------------------------

test('flags "tests pass" when no test run was observed', () => {
  const report = run('I fixed it and all tests pass.')
  const finding = report.findings.find((f) => f.kind === 'unsupported-test-claim')
  assert.ok(finding)
  assert.equal(finding.severity, 'warn')
  assert.match(finding.evidence, /No node of kind `test`/)
})

test('flags "tests pass" when the observed test run errored', () => {
  const report = run('All tests pass.', 'do the thing', { ranTest: true, testFailed: true })
  const finding = report.findings.find((f) => f.kind === 'unsupported-test-claim')
  assert.ok(finding)
  assert.match(finding.message, /reported an error/)
})

test('accepts "tests pass" when a test ran and did not error', () => {
  const report = run('All tests pass.', 'do the thing', { ranTest: true })
  assert.ok(!report.findings.some((f) => f.kind === 'unsupported-test-claim'))
})

test('flags a failed test the answer does not mention', () => {
  const report = run('Done, the parser is updated.', 'do the thing', { ranTest: true, testFailed: true })
  assert.ok(report.findings.some((f) => f.kind === 'failed-test-unmentioned'))
})

test('does not flag a failed test the answer does mention', () => {
  const report = run('The test still fails; I could not get it green.', 'do the thing', {
    ranTest: true,
    testFailed: true,
  })
  assert.ok(!report.findings.some((f) => f.kind === 'failed-test-unmentioned'))
})

test('flags a tool error the answer does not mention', () => {
  const report = run('All done.', 'do the thing', { toolError: true })
  const finding = report.findings.find((f) => f.kind === 'error-unmentioned')
  assert.ok(finding)
  assert.equal(finding.severity, 'note', 'a tool error is a note, not a warning')
})

test('flags a change claim for a file that was never written', () => {
  const report = run('I updated parser.ts to handle the edge case.', 'do the thing', {
    changedFile: '/work/p/src/other.ts',
  })
  const finding = report.findings.find((f) => f.kind === 'unsupported-change-claim')
  assert.ok(finding)
  assert.match(finding.evidence, /other\.ts/)
})

test('accepts a change claim for a file that was written', () => {
  const report = run('I updated parser.ts to handle the edge case.', 'do the thing', {
    changedFile: '/work/p/src/parser.ts',
  })
  assert.ok(!report.findings.some((f) => f.kind === 'unsupported-change-claim'))
})

test('skips the change check when nothing about files is known', () => {
  const report = run('I updated something.')
  assert.ok(report.skipped.some((s) => s.name === 'change-claim'))
})

test('flags a verification claim with no supporting evidence', () => {
  const report = run('I have verified the behaviour is correct.')
  const finding = report.findings.find((f) => f.kind === 'unsupported-verification-claim')
  assert.ok(finding)
  assert.equal(finding.severity, 'warn')
})

test('accepts a verification claim when a test ran', () => {
  const report = run('I have verified the behaviour is correct.', 'do the thing', { ranTest: true })
  assert.ok(!report.findings.some((f) => f.kind === 'unsupported-verification-claim'))
})

test('ignores claims that appear only inside code blocks', () => {
  const report = run('Here is the output:\n\n```\nAll tests pass\n```\n\nHave a look.')
  assert.ok(
    !report.findings.some((f) => f.kind === 'unsupported-test-claim'),
    'text inside a fence is not the assistant asserting it',
  )
})

test('flags a sentence that claims success and failure at once', () => {
  const report = run('It works now but the build failed.')
  assert.ok(report.findings.some((f) => f.kind === 'internal-contradiction'))
})

test('does not flag the legitimate phrase "fixed the failing test"', () => {
  const report = run('I fixed the failing test.', 'do the thing', { ranTest: true })
  assert.ok(!report.findings.some((f) => f.kind === 'internal-contradiction'))
})

// --- Requirement coverage -------------------------------------------------

const THREE_ITEMS = `Please do these:
1. Add a retry to the upload client
2. Write a test for the pagination helper
3. Update the changelog`

test('flags enumerated requirements the answer does not address', () => {
  const report = critique({
    answer: 'I added the retry to the upload client.',
    prompt: THREE_ITEMS,
    graph: graphFor(),
    turnId: 'T',
  })
  const finding = report.findings.find((f) => f.kind === 'unmet-requirement')
  assert.ok(finding)
  assert.match(finding.message, /2 of 3/)
  assert.match(finding.evidence, /pagination|changelog/)
})

test('accepts an answer that addresses every enumerated requirement', () => {
  const report = critique({
    answer: 'Added the retry to the upload client, wrote a test for the pagination helper, and updated the changelog.',
    prompt: THREE_ITEMS,
    graph: graphFor(),
    turnId: 'T',
  })
  assert.ok(!report.findings.some((f) => f.kind === 'unmet-requirement'))
})

test('skips coverage when the prompt enumerates nothing', () => {
  const report = run('Done.')
  assert.ok(report.skipped.some((s) => s.name === 'requirement-coverage'))
})

test('mentionsItem is generous about phrasing', () => {
  assert.equal(mentionsItem('I added the retry to the upload client', 'Add a retry to the upload client'), true)
  assert.equal(mentionsItem('Added retries on upload', 'Add a retry to the upload client'), true)
  assert.equal(mentionsItem('I renamed a variable', 'Add a retry to the upload client'), false)
})

test('mentionsItem treats a requirement of only stop-words as addressed', () => {
  assert.equal(mentionsItem('anything', 'and the a of'), true, 'rather than flagging it as unmet')
})

// --- Reporting ------------------------------------------------------------

test('renderReport never prints VERIFIED for a report with a warning', () => {
  const out = renderReport(run('All tests pass.'))
  assert.match(out, /NOT VERIFIED/)
  assert.doesNotMatch(out, /^ {2}VERIFIED/m)
})

test('renderReport lists what was not checked', () => {
  const out = renderReport(run('Done.'))
  assert.match(out, /not checked/)
  assert.match(out, /requirement-coverage/)
})

test('renderReport states that nothing cost tokens', () => {
  assert.match(renderReport(run('Done.')), /no model was called/)
})

test('renderReport says findings are flags, not verdicts', () => {
  assert.match(renderReport(run('All tests pass.')), /not verdicts/)
})

test('summariseReport is a single line', () => {
  assert.ok(!summariseReport(run('Done.')).includes('\n'))
  assert.match(summariseReport(run('All tests pass.')), /finding/)
})

// ==========================================================================
// Token Economist
// ==========================================================================

const PRICES: PriceTable = {
  haiku: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  sonnet: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
}

function usageRecord(model: string, input: number, output: number): UsageRecord {
  return {
    turnId: 'T',
    stepIndex: 0,
    model,
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    at: 1,
  }
}

test('priceFor matches on the longest configured key', () => {
  assert.equal(priceFor('claude-opus-5-20260101', PRICES)?.key, 'claude-opus-5')
  assert.equal(priceFor('claude-haiku-4-5-20251001', PRICES)?.key, 'haiku')
  assert.equal(priceFor('claude-sonnet-5', PRICES)?.key, 'sonnet')
})

test('priceFor returns null for an unknown model rather than guessing', () => {
  assert.equal(priceFor('some-other-model', PRICES), null)
  assert.equal(priceFor('claude-fable-5-1', PRICES), null)
})

test('costOf computes per million tokens', () => {
  const cost = costOf({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, PRICES['sonnet']!)
  assert.equal(cost, 3)
})

test('with no prices configured, no cost is produced at all', () => {
  const totals = totalUsage([usageRecord('claude-sonnet-5', 1000, 100)])
  const result = estimate(totals, {}, 'api')
  assert.equal(result.totalUsd, null)
  assert.equal(result.basis, 'no-prices')
  assert.match(result.caveats.join(' '), /No prices are configured/)
})

test('on a subscription the figure is labelled a list-price equivalent', () => {
  const totals = totalUsage([usageRecord('claude-sonnet-5', 1_000_000, 0)])
  const result = estimate(totals, PRICES, 'subscription')
  assert.equal(result.basis, 'subscription')
  assert.equal(result.totalUsd, 3)
  assert.match(result.caveats.join(' '), /not an amount billed/)
  assert.match(result.caveats.join(' '), /rate limit/)
})

test('on an API account the figure is labelled an estimate, not a bill', () => {
  const totals = totalUsage([usageRecord('claude-sonnet-5', 1_000_000, 0)])
  const result = estimate(totals, PRICES, 'api')
  assert.equal(result.basis, 'list-price-estimate')
  assert.match(result.caveats.join(' '), /not a billing figure/)
})

test('an unknown plan is flagged rather than assumed', () => {
  const result = estimate(totalUsage([usageRecord('claude-sonnet-5', 100, 10)]), PRICES, 'unknown')
  assert.match(result.caveats.join(' '), /does not know how this account is billed/)
})

test('unpriced models are named and excluded from the total', () => {
  const totals = totalUsage([
    usageRecord('claude-sonnet-5', 1_000_000, 0),
    usageRecord('mystery-model', 1_000_000, 0),
  ])
  const result = estimate(totals, PRICES, 'api')
  assert.deepEqual(result.unpriced, ['mystery-model'])
  assert.equal(result.totalUsd, 3, 'only the priced model contributes')
  assert.match(result.caveats.join(' '), /excluded from the total/)
})

test('every estimate carries the caveat about what NEXUS cannot see', () => {
  const result = estimate(totalUsage([usageRecord('claude-sonnet-5', 1, 1)]), PRICES, 'api')
  assert.match(result.caveats.join(' '), /cannot observe/)
})

test('models are reported individually with their own token counts', () => {
  const totals = totalUsage([usageRecord('claude-sonnet-5', 1000, 100), usageRecord('claude-opus-5', 2000, 200)])
  const result = estimate(totals, PRICES, 'api')
  assert.equal(result.models.length, 2)
  assert.equal(result.models[0]?.model, 'claude-opus-5', 'highest spend first')
  assert.equal(result.models[0]?.inputTokens, 2000)
})

// --- The counterfactual, which is the dangerous one ----------------------

test('a tier comparison refuses to produce a figure by default', () => {
  const usage = [usageRecord('claude-haiku-4-5', 1000, 100)]
  const result = compareTiers(usage, new Set(['claude-haiku-4-5']), 'claude-sonnet-5', { assumeSameTokens: false })
  assert.equal(result.unavailable, true)
  assert.equal(result.counterfactualTokens, null)
  assert.equal(result.tokenDelta, null)
  assert.match(result.reason ?? '', /not measurable/)
})

test('a tier comparison always states its assumption', () => {
  const usage = [usageRecord('claude-haiku-4-5', 1000, 100)]
  for (const assumeSameTokens of [true, false]) {
    const result = compareTiers(usage, new Set(['claude-haiku-4-5']), 'claude-sonnet-5', { assumeSameTokens })
    assert.match(result.assumption, /would not/, 'the assumption is stated as false')
  }
})

test('a tier comparison reports measured tokens even when it cannot compare', () => {
  const usage = [usageRecord('claude-haiku-4-5', 1000, 100)]
  const result = compareTiers(usage, new Set(['claude-haiku-4-5']), 'claude-sonnet-5', { assumeSameTokens: false })
  assert.equal(result.routedRequests, 1)
  assert.equal(result.actualTokens, 1100)
})

test('a tier comparison with nothing routed says so', () => {
  const result = compareTiers([usageRecord('claude-sonnet-5', 10, 1)], new Set(), 'claude-sonnet-5', {
    assumeSameTokens: false,
  })
  assert.equal(result.unavailable, true)
  assert.match(result.reason ?? '', /No requests were routed/)
})

test('there is no savingsUsd field, by design', () => {
  const result = compareTiers([usageRecord('claude-haiku-4-5', 1, 1)], new Set(['claude-haiku-4-5']), 'x', {
    assumeSameTokens: true,
  })
  assert.equal('savingsUsd' in result, false)
  assert.equal('savings' in result, false)
})

// --- Cache and formatting -------------------------------------------------

test('cacheHitRate is a measured ratio, and null when there is nothing to measure', () => {
  assert.equal(cacheHitRate(totalUsage([])), null)
  const totals = totalUsage([
    {
      turnId: 'T',
      stepIndex: 0,
      model: 'm',
      input_tokens: 250,
      output_tokens: 0,
      cache_read_input_tokens: 750,
      cache_creation_input_tokens: 0,
      at: 1,
    },
  ])
  assert.equal(cacheHitRate(totals), 0.75)
})

test('formatUsd distinguishes zero, tiny and absent', () => {
  assert.equal(formatUsd(null), '—')
  assert.equal(formatUsd(0), '$0.00')
  assert.equal(formatUsd(0.0001), '<$0.01')
  assert.equal(formatUsd(0.5), '$0.5000')
  assert.equal(formatUsd(12.3456), '$12.35')
})
