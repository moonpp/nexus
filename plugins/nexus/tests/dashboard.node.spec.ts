/**
 * Mission Control view-model tests.
 *
 * The dashboard's content is a pure function of NEXUS's state, so it is tested
 * here without mounting a drawing. `nexus.test.ts` covers the drawing itself
 * through the engine.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import {
  TABS,
  ago,
  bar,
  compact,
  formatRow,
  provenanceMark,
  renderDashboard,
  type DashboardInput,
  type TabKey,
} from '../src/modules/dashboard.ts'
import { DEFAULT_SETTINGS, type NexusSettings } from '../src/kernel/settings.ts'
import { totalUsage, type UsageRecord } from '../src/kernel/state.ts'

const NOW = 1_700_000_000_000

function settings(over: Partial<NexusSettings['enabled']> = {}): NexusSettings {
  const s = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as NexusSettings
  s.enabled = { ...s.enabled, router: true, ...over }
  return s
}

/** A graph holding a realistic turn. */
function builtGraph() {
  const graph = new SessionGraph({ maxNodes: 1000, storeContent: true, redactSecrets: true })
  const collector = new Collector(graph)
  let t = NOW - 60_000
  const at = () => (t += 1000)

  collector.onSessionStart({ cwd: '/work/project', model: 'claude-sonnet-5', surface: 'terminal', at: at() })
  collector.onPrompt({ text: 'Audit the auth module', at: at(), changed: false, corrections: 0, applied: false })
  collector.onTurnStart({ turnId: 'D1', text: 'Audit the auth module', at: at() })
  collector.onRequest({ turnId: 'D1', index: 0, model: 'claude-opus-5', at: at() })
  collector.onToolCall({ tool: 'Read', args: { file_path: '/work/project/src/auth.ts' }, turnId: 'D1', at: at() })
  collector.onToolCall({
    tool: 'Edit',
    args: { file_path: '/work/project/src/auth.ts', new_string: 'x' },
    turnId: 'D1',
    at: at(),
  })
  collector.onToolCall({ tool: 'Bash', args: { command: 'npm test' }, turnId: 'D1', at: at() })

  return { graph, collector }
}

const USAGE: UsageRecord[] = [
  {
    turnId: 'D1',
    stepIndex: 0,
    model: 'claude-opus-5',
    input_tokens: 4321,
    output_tokens: 765,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 50,
    at: NOW - 5000,
  },
]

function input(active: TabKey, over: Partial<DashboardInput> = {}): DashboardInput {
  const { graph } = builtGraph()
  return {
    active,
    settings: settings(),
    sessionModel: 'claude-sonnet-5',
    projectRoot: '/work/project',
    surface: 'terminal',
    started: true,
    graph,
    graphStats: graph.stats(),
    routing: [
      {
        turnId: 'D1',
        stepIndex: 0,
        engineResolved: 'claude-sonnet-5-5',
        requested: 'claude-opus-5-5',
        actual: 'claude-opus-5-5',
        tier: 'advanced',
        action: 'switch',
        reason: 'Escalating to the advanced tier: request assessed advanced (security).',
        expectation: 'costlier-tokens',
        outcome: 'applied',
        at: NOW - 10_000,
      },
    ],
    usage: USAGE,
    totals: totalUsage(USAGE),
    prompts: [],
    findings: [
      {
        tool: 'Bash',
        findings: [{ rule: 'git-reset-hard', severity: 'warn', message: 'Hard reset discards work.' }],
        at: NOW - 2000,
        outcome: 'asked',
      },
    ],
    failures: [],
    rateLimitPressure: 0.12,
    contextPressure: 0.3,
    columns: 100,
    now: NOW,
    provenance: null,
    ...over,
  }
}

/** All row text of a view, joined, for substring assertions. */
function textOf(active: TabKey, over: Partial<DashboardInput> = {}): string {
  const view = renderDashboard(input(active, over))
  return view.rows.map((r) => formatRow(r, 100)).join('\n')
}

// --- Structure ------------------------------------------------------------

test('every section the brief names has a tab', () => {
  const labels = TABS.map((t) => t.label)
  assert.deepEqual(labels, [
    'Neural Map',
    'Execution',
    'Intelligence',
    'Analytics',
    'Sources',
    'History',
    'Guardian',
  ])
})

test('each tab has a unique hotkey and key', () => {
  assert.equal(new Set(TABS.map((t) => t.hotkey)).size, TABS.length)
  assert.equal(new Set(TABS.map((t) => t.key)).size, TABS.length)
})

test('every tab renders without throwing and produces rows', () => {
  for (const tab of TABS) {
    const view = renderDashboard(input(tab.key))
    assert.equal(view.active, tab.key)
    assert.ok(view.rows.length > 0, `${tab.key} produced no rows`)
    assert.ok(view.footer.length > 0)
  }
})

test('an empty session still renders every tab', () => {
  const empty = new SessionGraph({ maxNodes: 10, storeContent: true, redactSecrets: true })
  for (const tab of TABS) {
    const view = renderDashboard(
      input(tab.key, {
        graph: empty,
        graphStats: empty.stats(),
        routing: [],
        usage: [],
        totals: totalUsage([]),
        findings: [],
        contextPressure: null,
        rateLimitPressure: 0,
      }),
    )
    assert.ok(view.rows.length > 0, `${tab.key} was blank on an empty session`)
  }
})

// --- Content --------------------------------------------------------------

test('Neural Map separates observed from inferred edges', () => {
  const out = textOf('map')
  assert.match(out, /= observed/)
  assert.match(out, /~ inferred/)
  assert.match(out, /may be wrong/)
})

test('Sources lists the files the session touched, with read and write counts', () => {
  const out = textOf('sources')
  assert.match(out, /auth\.ts/)
  assert.match(out, /1 read, 1 write/)
})

test('Sources explains each inferred relationship', () => {
  const out = textOf('sources')
  assert.match(out, /Inferred relationships/)
  assert.match(out, /no id|most recent|matches this prompt/)
})

test('Execution reports real tool and change counts', () => {
  const out = textOf('execution')
  assert.match(out, /tool calls\s+3/, 'the Read, the Edit and the npm test run')
  assert.match(out, /file changes\s+1/)
})

test('Intelligence shows the routing decision and its stated reason', () => {
  const out = textOf('intelligence')
  assert.match(out, /claude-sonnet-5-5 . claude-opus-5-5 \(ran\)/)
  assert.match(out, /request assessed advanced/)
})

test('Intelligence separates a switch that ran from one that did not', () => {
  const out = textOf('intelligence')
  assert.match(out, /Did the switch take effect\?/)
  assert.match(out, /= applied\s+1/)
  assert.match(out, /something else ran\s+0/)
})

test('Intelligence refuses to imply a saving when something else ran', () => {
  // The real failure: NEXUS asked for Haiku, a fallback answered on Opus 4.8,
  // and the old panel showed only "-> haiku", which read as a success.
  const diverged = renderDashboard(
    input('intelligence', {
      routing: [
        {
          turnId: 'D1',
          stepIndex: 0,
          engineResolved: 'claude-opus-5',
          requested: 'claude-haiku-5-5',
          actual: 'claude-opus-4-8',
          tier: 'light',
          action: 'switch',
          reason: 'Routing to the light tier in balanced mode.',
          expectation: 'cheaper-tokens',
          outcome: 'diverged',
          at: NOW - 1000,
        },
      ],
    }),
  )
  const out = diverged.rows.map((r) => formatRow(r, 100)).join('\n')

  assert.match(out, /asked claude-haiku-5-5, claude-opus-4-8 RAN/, 'all three models are shown')
  assert.match(out, /something else ran\s+1/)
  assert.match(out, /did not run on the requested model, so no saving was made/)
  assert.match(out, /\/nexus models/)
})

test('a pending switch is not counted as applied', () => {
  const pending = renderDashboard(
    input('intelligence', {
      routing: [
        {
          turnId: 'D2',
          stepIndex: 0,
          engineResolved: 'claude-opus-5',
          requested: 'claude-haiku-5-5',
          actual: null,
          tier: 'light',
          action: 'switch',
          reason: 'Routing to the light tier.',
          expectation: 'cheaper-tokens',
          outcome: 'pending',
          at: NOW,
        },
      ],
    }),
  )
  const out = pending.rows.map((r) => formatRow(r, 100)).join('\n')
  assert.match(out, /awaiting response/)
  assert.match(out, /= applied\s+0/)
})

test('Analytics reports measured tokens and refuses to invent a cost', () => {
  const out = textOf('analytics')
  assert.match(out, /4\.3k/, 'input tokens, compacted')
  assert.match(out, /765/)
  assert.match(out, /No cost shown/)
  assert.match(out, /not billed/)
})

test('Analytics labels a configured-price figure as an estimate, not a bill', () => {
  const priced = settings()
  priced.economist.pricesPerMTok = { 'claude-opus-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } }
  const out = textOf('analytics', { settings: priced })
  assert.match(out, /estimate/)
  assert.match(out, /not a billing figure/)
  // The plan is unknown by default, and that is said rather than assumed.
  assert.match(out, /does not know how this account is billed/)
  assert.match(out, /cannot observe/, 'the caveat about unobserved usage is always shown')
})

test('Analytics calls a subscription figure a list-price equivalent', () => {
  const priced = settings()
  priced.economist.pricesPerMTok = { 'claude-opus-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } }
  priced.economist.plan = 'subscription'
  const out = textOf('analytics', { settings: priced })
  assert.match(out, /list-price equivalent/)
  assert.match(out, /not an amount billed/)
  assert.match(out, /rate limit/)
  assert.doesNotMatch(out, /not a billing figure/, 'the API wording is not used for a subscription')
})

test('Guardian states the invariant and shows the audit trail', () => {
  const out = textOf('guardian')
  assert.match(out, /only make a permission decision stricter, never looser/)
  assert.match(out, /git-reset-hard/)
})

test('Guardian being off is shown as a warning state', () => {
  const view = renderDashboard(input('guardian', { settings: settings({ guardian: false }) }))
  const out = view.rows.map((r) => formatRow(r, 100)).join('\n')
  assert.match(out, /state\s+off/)
})

test('History reports prompts, and says Time Machine is off rather than absent', () => {
  const out = textOf('history')
  assert.match(out, /Prompts/)
  assert.match(out, /Time Machine module, which is off/)
  assert.match(out, /nexus on timeMachine/)
})

test('History points at the Time Machine commands once it is on', () => {
  const on = settings({ timeMachine: true })
  const out = textOf('history', { settings: on })
  assert.match(out, /\/nexus history/)
  assert.match(out, /\/nexus diff/)
  assert.doesNotMatch(out, /not built/)
})

test('a disabled module is reported, not silently blank', () => {
  for (const [tab, pattern] of [
    ['map', /Neural Workspace module is off/],
    ['sources', /Neural Workspace module is off/],
  ] as const) {
    const out = textOf(tab, { settings: settings({ workspace: false }) })
    assert.match(out, pattern)
    assert.match(out, /nexus on workspace/)
  }
})

test('the router being off is stated, with earlier decisions still shown', () => {
  const out = textOf('intelligence', { settings: settings({ router: false }) })
  assert.match(out, /Model Router module is off/)
  assert.match(out, /recorded before it was turned off/)
})

test('a session that has not started says so', () => {
  const view = renderDashboard(input('map', { started: false }))
  assert.match(formatRow(view.rows[0]!, 100), /Session start has not completed/)
})

// --- Accessibility --------------------------------------------------------

test('severity and provenance carry a symbol, not colour alone', () => {
  // A reader without colour vision, or a terminal with a limited palette,
  // must still be able to tell these apart.
  assert.equal(provenanceMark('observed').symbol, '=')
  assert.equal(provenanceMark('inferred').symbol, '~')
  assert.notEqual(provenanceMark('observed').symbol, provenanceMark('inferred').symbol)

  const guardian = renderDashboard(input('guardian'))
  const notes = guardian.rows.filter((r) => r.kind === 'note')
  assert.ok(notes.length > 0)
  for (const note of notes) {
    assert.ok(note.kind === 'note' && note.symbol.length > 0, 'every note has a symbol')
  }
})

test('no row relies on a colour that is not also carried by text', () => {
  for (const tab of TABS) {
    const view = renderDashboard(input(tab.key))
    for (const row of view.rows) {
      if (row.kind === 'note') assert.ok(row.symbol.trim().length > 0)
      if (row.kind === 'bar') assert.ok(row.value.trim().length > 0, 'a bar always has a numeric value too')
    }
  }
})

// --- Helpers --------------------------------------------------------------

test('bar renders proportionally and clamps out-of-range input', () => {
  assert.equal(bar(0, 10).replace(/░/g, '').length, 0)
  assert.equal(bar(1, 10).replace(/█/g, '').length, 0)
  assert.equal(bar(0.5, 10).length, 10)
  assert.equal(bar(-5, 10).replace(/░/g, '').length, 0, 'negative clamps to empty')
  assert.equal(bar(99, 10).replace(/█/g, '').length, 0, 'over 1 clamps to full')
  assert.equal(bar(Number.NaN, 10).length, 10, 'NaN does not produce a broken bar')
})

test('bar never exceeds a sane width', () => {
  assert.ok(bar(1, 10_000).length <= 40)
  assert.ok(bar(1, -5).length >= 4)
})

test('compact shortens large numbers', () => {
  assert.equal(compact(999), '999')
  assert.equal(compact(4321), '4.3k')
  assert.equal(compact(2_500_000), '2.5M')
  assert.equal(compact(Number.NaN), '—')
})

test('ago reports relative time', () => {
  assert.equal(ago(NOW - 5_000, NOW), '5s ago')
  assert.equal(ago(NOW - 120_000, NOW), '2m ago')
  assert.equal(ago(NOW - 7_200_000, NOW), '2h ago')
  assert.equal(ago(NOW + 5_000, NOW), '0s ago', 'a clock skew does not produce a negative')
})

test('formatRow handles every row kind', () => {
  assert.equal(formatRow({ kind: 'blank' }, 80), '')
  assert.equal(formatRow({ kind: 'heading', text: 'H' }, 80), 'H')
  assert.match(formatRow({ kind: 'kv', label: 'a', value: 'b' }, 80), /^a\s+b$/)
  assert.equal(formatRow({ kind: 'text', text: 'hello' }, 80), 'hello')
  assert.equal(formatRow({ kind: 'note', symbol: '▲', text: 'careful' }, 80), '▲ careful')
  assert.match(formatRow({ kind: 'bar', label: 'x', fraction: 0.5, value: '50%' }, 80), /█.*░.*50%/)
})
