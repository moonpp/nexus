/**
 * Module 4 — Mission Control dashboard: the view model.
 *
 * Pure. This file turns NEXUS's state into a list of row descriptors; the
 * `ui.render` hook in `register.ts` maps those rows onto the engine's `Box`,
 * `Text` and `Button` elements. The split exists so the dashboard's content is
 * testable without mounting a drawing, and so one view model renders on every
 * surface the engine supports.
 *
 * ## What this draws on, and what it does not
 *
 * The native pane is real: `ui.render` on the `Pane` render site, confirmed
 * present on this build by `claude plugin validate`. There is no embedded
 * browser and no local server, and NEXUS has no network access at all — the
 * `calls:` line in validation has no `$.http`. The companion HTML view in
 * `visualise.ts` is a file written to disk that the user opens themselves.
 *
 * ## Accessibility
 *
 * Severity and provenance are carried by a **symbol as well as a colour**, so
 * the panel is readable without colour vision and in a terminal with a limited
 * palette. Nothing animates: a pane redraws only when the data changes.
 */

import { cacheHitRate, estimate, formatUsd } from './economist.ts'
import type { GraphStats, SessionGraph } from './graph.ts'
import type { NexusSettings } from '../kernel/settings.ts'
import type { FindingRecord, PromptRecord, RoutingRecord, UsageRecord, UsageTotals } from '../kernel/state.ts'

/** The seven sections the brief names. */
export type TabKey = 'map' | 'execution' | 'intelligence' | 'analytics' | 'sources' | 'history' | 'guardian'

export const TABS: readonly { key: TabKey; label: string; hotkey: string }[] = [
  { key: 'map', label: 'Neural Map', hotkey: '1' },
  { key: 'execution', label: 'Execution', hotkey: '2' },
  { key: 'intelligence', label: 'Intelligence', hotkey: '3' },
  { key: 'analytics', label: 'Analytics', hotkey: '4' },
  { key: 'sources', label: 'Sources', hotkey: '5' },
  { key: 'history', label: 'History', hotkey: '6' },
  { key: 'guardian', label: 'Guardian', hotkey: '7' },
]

/**
 * Palette, as engine colour names.
 *
 * `Text`'s `color` takes a theme key or a plain colour name. Plain names are
 * used here so the panel looks the same on any theme, with the electric
 * blue/violet accents the brief asks for against the terminal's own dark
 * ground. NEXUS does not paint a background: a pane sits on the app's.
 */
export const COLOR = {
  accent: 'cyan',
  accent2: 'magenta',
  ok: 'green',
  warn: 'yellow',
  bad: 'red',
  dim: 'gray',
  text: 'white',
} as const

export type Color = (typeof COLOR)[keyof typeof COLOR]

/** One line of the panel. */
export type Row =
  | { kind: 'blank' }
  /** A section heading. */
  | { kind: 'heading'; text: string }
  /** A label and value pair, aligned into two columns. */
  | { kind: 'kv'; label: string; value: string; color?: Color }
  /** A free line of text. */
  | { kind: 'text'; text: string; color?: Color; dim?: boolean; bold?: boolean }
  /** A horizontal bar: `fraction` is 0..1. */
  | { kind: 'bar'; label: string; fraction: number; value: string; color?: Color }
  /** A note the user should read, carrying a symbol as well as a colour. */
  | { kind: 'note'; symbol: string; text: string; color?: Color }

export interface DashboardView {
  tabs: readonly { key: TabKey; label: string; hotkey: string }[]
  active: TabKey
  rows: Row[]
  /** One line under the panel. */
  footer: string
}

/** Everything the dashboard reads. Passed in so the view model stays pure. */
export interface DashboardInput {
  active: TabKey
  settings: NexusSettings
  sessionModel: string
  projectRoot: string
  surface: string
  started: boolean
  graph: SessionGraph
  graphStats: GraphStats
  routing: readonly RoutingRecord[]
  usage: readonly UsageRecord[]
  totals: UsageTotals
  prompts: readonly PromptRecord[]
  findings: readonly FindingRecord[]
  failures: readonly { event: string; message: string; at: number }[]
  /** Highest plan-limit pressure, 0..1. */
  rateLimitPressure: number
  /** Context-window fill 0..1, or null when the build reports none. */
  contextPressure: number | null
  /** Width available for the body, from `e.props.bodyColumns`. */
  columns: number
  /** Wall-clock now, for relative times. Passed in to stay deterministic. */
  now: number
  /** The verifier's last provenance report, when it has run. */
  provenance: {
    counts: { 'direct-evidence': number; derived: number; unsupported: number; contradicted: number }
    claims: number
  } | null
}

const BAR_FULL = '█'
const BAR_EMPTY = '░'

/** Render a proportional bar as text, clamped to the available width. */
export function bar(fraction: number, width: number): string {
  const w = Math.max(4, Math.min(width, 40))
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
  const filled = Math.round(clamped * w)
  return BAR_FULL.repeat(filled) + BAR_EMPTY.repeat(w - filled)
}

/** `1.2k`, `3.4M` — compact counts for a narrow pane. */
export function compact(n: number): string {
  if (!Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

/** `12s ago`, `4m ago`. */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.round(minutes / 60)}h ago`
}

function severityMark(severity: string): { symbol: string; color: Color } {
  if (severity === 'critical') return { symbol: '✖', color: COLOR.bad }
  if (severity === 'warn') return { symbol: '▲', color: COLOR.warn }
  return { symbol: '·', color: COLOR.dim }
}

/** Observed and inferred carry a symbol, not only a colour. */
export function provenanceMark(provenance: string): { symbol: string; color: Color } {
  return provenance === 'observed'
    ? { symbol: '=', color: COLOR.ok }
    : { symbol: '~', color: COLOR.warn }
}

function moduleOffNote(name: string, id: string): Row[] {
  return [
    { kind: 'note', symbol: '○', text: `The ${name} module is off.`, color: COLOR.dim },
    { kind: 'text', text: `Turn it on with  /nexus on ${id}`, dim: true },
  ]
}

// --- Sections -------------------------------------------------------------

function mapSection(input: DashboardInput): Row[] {
  if (!input.settings.enabled.workspace) return moduleOffNote('Neural Workspace', 'workspace')

  const s = input.graphStats
  const rows: Row[] = []

  rows.push({ kind: 'heading', text: 'Session graph' })
  rows.push({ kind: 'kv', label: 'nodes', value: `${s.nodes}${s.evictedNodes > 0 ? ` (+${s.evictedNodes} evicted)` : ''}` })
  rows.push({ kind: 'kv', label: 'edges', value: String(s.edges) })

  const total = s.observedEdges + s.inferredEdges
  if (total > 0) {
    rows.push({ kind: 'blank' })
    rows.push({
      kind: 'bar',
      label: '= observed',
      fraction: s.observedEdges / total,
      value: String(s.observedEdges),
      color: COLOR.ok,
    })
    rows.push({
      kind: 'bar',
      label: '~ inferred',
      fraction: s.inferredEdges / total,
      value: String(s.inferredEdges),
      color: COLOR.warn,
    })
    rows.push({
      kind: 'text',
      text: 'An inferred edge was correlated by NEXUS and may be wrong.',
      dim: true,
    })
  }

  const kinds = Object.entries(s.byKind).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
  if (kinds.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Nodes by kind' })
    const max = Math.max(...kinds.map(([, n]) => n ?? 0))
    for (const [kind, n] of kinds.slice(0, 8)) {
      rows.push({ kind: 'bar', label: kind, fraction: (n ?? 0) / max, value: String(n), color: COLOR.accent })
    }
  }

  const recent = input.graph.timeline().slice(-6).reverse()
  if (recent.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Latest activity' })
    for (const entry of recent) {
      rows.push({
        kind: 'text',
        text: `${entry.kind.padEnd(8)} ${entry.label}`,
        color: COLOR.text,
      })
    }
  }

  if (s.nodes === 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'note', symbol: '○', text: 'No events recorded yet. Send a prompt.', color: COLOR.dim })
  }

  return rows
}

function executionSection(input: DashboardInput): Row[] {
  const rows: Row[] = []
  rows.push({ kind: 'heading', text: 'Session' })
  rows.push({ kind: 'kv', label: 'model', value: input.sessionModel === '' ? '(unknown)' : input.sessionModel })
  rows.push({ kind: 'kv', label: 'surface', value: input.surface === '' ? '(unknown)' : input.surface })
  rows.push({ kind: 'kv', label: 'root', value: input.projectRoot === '' ? '(unknown)' : input.projectRoot })

  if (input.contextPressure !== null) {
    rows.push({ kind: 'blank' })
    rows.push({
      kind: 'bar',
      label: 'context used',
      fraction: input.contextPressure,
      value: `${Math.round(input.contextPressure * 100)}%`,
      color: input.contextPressure > 0.85 ? COLOR.bad : input.contextPressure > 0.6 ? COLOR.warn : COLOR.ok,
    })
  }

  const tools = input.graph.search({ kinds: ['tool', 'test'] })
  const changes = input.graph.search({ kinds: ['change'] })
  const errors = input.graph.search({ kinds: ['error'] })

  rows.push({ kind: 'blank' })
  rows.push({ kind: 'heading', text: 'This session' })
  rows.push({ kind: 'kv', label: 'tool calls', value: String(tools.length) })
  rows.push({ kind: 'kv', label: 'file changes', value: String(changes.length) })
  rows.push({
    kind: 'kv',
    label: 'errors',
    value: String(errors.length),
    color: errors.length > 0 ? COLOR.bad : COLOR.ok,
  })

  // Tool calls only: a `change` node is a record *of* a write, so including
  // it here would list every edit twice.
  const latest = input.graph.search({ kinds: ['tool', 'test'] }).slice(-6).reverse()
  if (latest.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Recent tool activity' })
    for (const node of latest) {
      rows.push({ kind: 'text', text: `${ago(node.at, input.now).padEnd(9)} ${node.label}` })
    }
  }

  if (errors.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Errors' })
    for (const node of errors.slice(-4).reverse()) {
      rows.push({ kind: 'note', symbol: '✖', text: node.label, color: COLOR.bad })
    }
  }

  return rows
}

function intelligenceSection(input: DashboardInput): Row[] {
  const rows: Row[] = []
  rows.push({ kind: 'heading', text: 'Router' })
  rows.push({
    kind: 'kv',
    label: 'state',
    value: input.settings.enabled.router ? `on · ${input.settings.router.mode}` : 'off',
    color: input.settings.enabled.router ? COLOR.ok : COLOR.dim,
  })
  rows.push({ kind: 'kv', label: 'pinned tier', value: '—' })

  if (!input.settings.enabled.router) {
    rows.push({ kind: 'blank' })
    rows.push(...moduleOffNote('Model Router', 'router'))
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'text', text: 'Decisions below were recorded before it was turned off.', dim: true })
  }

  const switches = input.routing.filter((r) => r.action === 'switch')
  rows.push({ kind: 'blank' })
  rows.push({ kind: 'kv', label: 'decisions', value: String(input.routing.length) })
  rows.push({ kind: 'kv', label: 'switches', value: String(switches.length), color: COLOR.accent2 })

  const byTier = new Map<string, number>()
  for (const r of input.routing) byTier.set(String(r.tier), (byTier.get(String(r.tier)) ?? 0) + 1)
  if (byTier.size > 0) {
    const max = Math.max(...byTier.values())
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Requests by tier' })
    for (const [tier, n] of [...byTier.entries()].sort((a, b) => b[1] - a[1])) {
      rows.push({ kind: 'bar', label: tier, fraction: n / max, value: String(n), color: COLOR.accent })
    }
  }

  /*
   * Outcomes, reported separately from decisions.
   *
   * A switch is a request, not a result. NEXUS asked for Haiku on a real
   * session and a fallback answered on Opus 4.8; counting that as a saving is
   * the thing this block exists to prevent.
   */
  const applied = input.routing.filter((r) => r.outcome === 'applied').length
  const diverged = input.routing.filter((r) => r.outcome === 'diverged').length
  const noUsage = input.routing.filter((r) => r.outcome === 'no-usage').length
  const pending = input.routing.filter((r) => r.outcome === 'pending').length

  if (switches.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Did the switch take effect?' })
    rows.push({ kind: 'kv', label: '= applied', value: String(applied), color: COLOR.ok })
    rows.push({
      kind: 'kv',
      label: '✖ something else ran',
      value: String(diverged),
      color: diverged > 0 ? COLOR.bad : COLOR.dim,
    })
    rows.push({
      kind: 'kv',
      label: '? no usage reported',
      value: String(noUsage),
      color: noUsage > 0 ? COLOR.warn : COLOR.dim,
    })
    if (pending > 0) rows.push({ kind: 'kv', label: '· awaiting response', value: String(pending) })

    if (diverged > 0 || noUsage > 0) {
      rows.push({
        kind: 'note',
        symbol: '✖',
        text: `${diverged + noUsage} switch(es) did not run on the requested model, so no saving was made.`,
        color: COLOR.bad,
      })
      rows.push({ kind: 'text', text: 'Run /nexus models for what NEXUS observed.', dim: true })
    }
  }

  const recent = [...input.routing].slice(-5).reverse()
  if (recent.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Why each decision was made' })
    for (const r of recent) {
      const mark = r.action === 'switch' ? '→' : '·'
      // All three models, so a divergence is visible rather than implied.
      const line =
        r.requested === null
          ? r.engineResolved
          : r.actual === null
            ? `${r.engineResolved} → ${r.requested} (awaiting response)`
            : r.actual === r.requested
              ? `${r.engineResolved} → ${r.requested} (ran)`
              : `${r.engineResolved} → asked ${r.requested}, ${r.actual} RAN`
      rows.push({
        kind: 'text',
        text: `${mark} ${line}`,
        color: r.outcome === 'diverged' || r.outcome === 'no-usage' ? COLOR.bad : r.action === 'switch' ? COLOR.accent2 : COLOR.dim,
      })
      rows.push({ kind: 'text', text: `  ${r.reason}`, dim: true })
    }
  } else {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'note', symbol: '○', text: 'No routing decisions yet.', color: COLOR.dim })
  }

  return rows
}

function analyticsSection(input: DashboardInput): Row[] {
  const rows: Row[] = []
  const t = input.totals

  rows.push({ kind: 'heading', text: 'Tokens, as the API reported them' })
  rows.push({ kind: 'kv', label: 'requests', value: String(t.requests) })
  rows.push({ kind: 'kv', label: 'input', value: compact(t.input) })
  rows.push({ kind: 'kv', label: 'output', value: compact(t.output) })
  rows.push({ kind: 'kv', label: 'cache read', value: compact(t.cacheRead), color: COLOR.ok })
  rows.push({ kind: 'kv', label: 'cache write', value: compact(t.cacheWrite) })

  const hitRate = cacheHitRate(t)
  if (hitRate !== null) {
    rows.push({ kind: 'blank' })
    rows.push({
      kind: 'bar',
      label: 'served from cache',
      fraction: hitRate,
      value: `${Math.round(hitRate * 100)}%`,
      color: COLOR.ok,
    })
  }

  const models = Object.entries(t.byModel)
  if (models.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'By model' })
    const max = Math.max(...models.map(([, b]) => b.input + b.output))
    for (const [model, b] of models.sort((a, b) => b[1].input + b[1].output - (a[1].input + a[1].output))) {
      rows.push({
        kind: 'bar',
        label: model,
        fraction: (b.input + b.output) / max,
        value: `${b.requests} req · ${compact(b.input + b.output)} tok`,
        color: COLOR.accent,
      })
    }
  }

  rows.push({ kind: 'blank' })
  if (input.rateLimitPressure > 0) {
    rows.push({
      kind: 'bar',
      label: 'plan limit used',
      fraction: input.rateLimitPressure,
      value: `${Math.round(input.rateLimitPressure * 100)}%`,
      color: input.rateLimitPressure > 0.9 ? COLOR.bad : input.rateLimitPressure > 0.7 ? COLOR.warn : COLOR.ok,
    })
  }

  rows.push({ kind: 'blank' })
  rows.push({ kind: 'heading', text: 'Cost' })

  const cost = estimate(t, input.settings.economist.pricesPerMTok, input.settings.economist.plan)

  if (cost.basis === 'no-prices') {
    rows.push({
      kind: 'note',
      symbol: '○',
      text: 'No cost shown: NEXUS ships no price table.',
      color: COLOR.dim,
    })
    rows.push({
      kind: 'text',
      text: 'Token counts above are measured. A subscription plan is not billed',
      dim: true,
    })
    rows.push({ kind: 'text', text: 'per token, so converting them to money would be a guess.', dim: true })
    rows.push({ kind: 'text', text: 'Configure prices in the plugin store to see an estimate.', dim: true })
  } else {
    rows.push({
      kind: 'kv',
      label: cost.basis === 'subscription' ? 'list-price equivalent' : 'estimate',
      value: formatUsd(cost.totalUsd),
      color: COLOR.warn,
    })
    for (const model of cost.models) {
      if (model.usd === null) continue
      rows.push({ kind: 'kv', label: `  ${model.model}`, value: formatUsd(model.usd) })
    }
    rows.push({ kind: 'blank' })
    for (const caveat of cost.caveats) {
      rows.push({ kind: 'note', symbol: '~', text: caveat, color: COLOR.warn })
    }
  }

  return rows
}

function sourcesSection(input: DashboardInput): Row[] {
  if (!input.settings.enabled.workspace) return moduleOffNote('Neural Workspace', 'workspace')

  const rows: Row[] = []
  const files = input.graph.search({ kinds: ['file'] })
  const urls = input.graph.search({ kinds: ['url', 'document'] })

  if (input.provenance !== null && input.provenance.claims > 0) {
    const p = input.provenance.counts
    rows.push({ kind: 'heading', text: 'Claim provenance (last answer)' })
    rows.push({ kind: 'kv', label: '= direct evidence', value: String(p['direct-evidence']), color: COLOR.ok })
    rows.push({ kind: 'kv', label: '~ derived', value: String(p.derived), color: COLOR.warn })
    rows.push({ kind: 'kv', label: '? unsupported', value: String(p.unsupported), color: COLOR.warn })
    rows.push({
      kind: 'kv',
      label: '✖ contradicted',
      value: String(p.contradicted),
      color: p.contradicted > 0 ? COLOR.bad : COLOR.dim,
    })
    rows.push({ kind: 'text', text: '/nexus sources for the evidence behind each.', dim: true })
    rows.push({ kind: 'blank' })
  }

  rows.push({ kind: 'heading', text: 'Files touched' })
  if (files.length === 0) {
    rows.push({ kind: 'note', symbol: '○', text: 'None recorded yet.', color: COLOR.dim })
  }
  for (const file of files.slice(-10)) {
    const detail = input.graph.detail(file.id)
    const reads = detail?.incoming.filter((i) => i.edge.kind === 'reads-from').length ?? 0
    const writes = detail?.incoming.filter((i) => i.edge.kind === 'modifies').length ?? 0
    rows.push({
      kind: 'text',
      text: `${file.label}`,
      color: writes > 0 ? COLOR.accent2 : COLOR.text,
    })
    rows.push({
      kind: 'text',
      text: `  ${reads} read${reads === 1 ? '' : 's'}, ${writes} write${writes === 1 ? '' : 's'}`,
      dim: true,
    })
  }

  if (urls.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'External sources' })
    for (const url of urls.slice(-6)) {
      rows.push({ kind: 'text', text: url.label, color: COLOR.accent })
    }
  }

  const inferred = input.graph.edges().filter((e) => e.provenance === 'inferred')
  if (inferred.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Inferred relationships' })
    const seen = new Set<string>()
    for (const edge of inferred) {
      if (seen.has(edge.basis)) continue
      seen.add(edge.basis)
      const from = input.graph.node(edge.from)
      const to = input.graph.node(edge.to)
      rows.push({
        kind: 'note',
        symbol: '~',
        text: `${from?.kind ?? '?'} ${edge.kind} ${to?.kind ?? '?'}`,
        color: COLOR.warn,
      })
      rows.push({ kind: 'text', text: `  ${edge.basis}`, dim: true })
    }
  }

  return rows
}

function historySection(input: DashboardInput): Row[] {
  const rows: Row[] = []

  rows.push({ kind: 'heading', text: 'Prompts' })
  const corrected = input.prompts.filter((p) => p.changed).length
  rows.push({ kind: 'kv', label: 'mode', value: input.settings.promptArchitect.mode })
  rows.push({ kind: 'kv', label: 'seen', value: String(input.prompts.length) })
  rows.push({ kind: 'kv', label: 'corrected', value: String(corrected), color: corrected > 0 ? COLOR.accent : COLOR.dim })

  const withHints = input.prompts.filter((p) => p.hints.length > 0)
  if (withHints.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Structural observations' })
    for (const p of withHints.slice(-4)) {
      for (const hint of p.hints) {
        rows.push({ kind: 'note', symbol: '▲', text: hint.kind, color: COLOR.warn })
        rows.push({ kind: 'text', text: `  ${hint.message}`, dim: true })
      }
    }
  }

  const changes = input.graph.search({ kinds: ['change'] })
  rows.push({ kind: 'blank' })
  rows.push({ kind: 'heading', text: 'File changes' })
  if (changes.length === 0) {
    rows.push({ kind: 'note', symbol: '○', text: 'None recorded yet.', color: COLOR.dim })
  }
  for (const change of changes.slice(-8).reverse()) {
    rows.push({ kind: 'text', text: `${ago(change.at, input.now).padEnd(9)} ${change.label}` })
  }

  rows.push({ kind: 'blank' })
  if (input.settings.enabled.timeMachine) {
    rows.push({
      kind: 'text',
      text: '/nexus history for session milestones and git state, /nexus diff <path> for one file.',
      dim: true,
    })
  } else {
    rows.push({
      kind: 'note',
      symbol: '○',
      text: 'Checkpoints and git history need the Time Machine module, which is off.',
      color: COLOR.dim,
    })
    rows.push({ kind: 'text', text: 'Turn it on with  /nexus on timeMachine', dim: true })
  }

  return rows
}

function guardianSection(input: DashboardInput): Row[] {
  const rows: Row[] = []

  rows.push({ kind: 'heading', text: 'Guardian' })
  rows.push({
    kind: 'kv',
    label: 'state',
    value: input.settings.enabled.guardian ? 'on' : 'off',
    color: input.settings.enabled.guardian ? COLOR.ok : COLOR.bad,
  })
  rows.push({ kind: 'kv', label: 'destructive commands', value: input.settings.guardian.destructiveCommands })
  rows.push({ kind: 'kv', label: 'outside project', value: input.settings.guardian.outsideProject })
  rows.push({
    kind: 'kv',
    label: 'secret redaction',
    value: input.settings.guardian.redactSecrets ? 'on' : 'off',
    color: input.settings.guardian.redactSecrets ? COLOR.ok : COLOR.warn,
  })

  rows.push({ kind: 'blank' })
  rows.push({
    kind: 'note',
    symbol: '=',
    text: 'Guardian can only make a permission decision stricter, never looser.',
    color: COLOR.ok,
  })

  const denied = input.findings.filter((f) => f.outcome === 'denied')
  rows.push({ kind: 'blank' })
  rows.push({ kind: 'kv', label: 'calls flagged', value: String(input.findings.length) })
  rows.push({
    kind: 'kv',
    label: 'refused',
    value: String(denied.length),
    color: denied.length > 0 ? COLOR.bad : COLOR.ok,
  })
  rows.push({ kind: 'kv', label: 'secrets removed', value: String(input.graphStats.redactions) })

  const ruleCounts = new Map<string, { n: number; severity: string }>()
  for (const record of input.findings) {
    for (const f of record.findings) {
      const current = ruleCounts.get(f.rule)
      ruleCounts.set(f.rule, { n: (current?.n ?? 0) + 1, severity: f.severity })
    }
  }
  if (ruleCounts.size > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Findings by rule' })
    for (const [rule, info] of [...ruleCounts.entries()].sort((a, b) => b[1].n - a[1].n)) {
      const mark = severityMark(info.severity)
      rows.push({ kind: 'note', symbol: mark.symbol, text: `${rule} × ${info.n}`, color: mark.color })
    }
  }

  const recent = input.findings.slice(-3).reverse()
  if (recent.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Audit trail' })
    for (const record of recent) {
      rows.push({
        kind: 'text',
        text: `${ago(record.at, input.now).padEnd(9)} ${record.tool} — ${record.outcome}`,
      })
      for (const f of record.findings) {
        const mark = severityMark(f.severity)
        rows.push({ kind: 'note', symbol: mark.symbol, text: `  ${f.message}`, color: mark.color })
      }
    }
  }

  if (input.failures.length > 0) {
    rows.push({ kind: 'blank' })
    rows.push({ kind: 'heading', text: 'Hook failures' })
    rows.push({
      kind: 'text',
      text: 'A failed NEXUS hook is skipped by the engine; the session continues.',
      dim: true,
    })
    for (const f of input.failures.slice(-4).reverse()) {
      rows.push({ kind: 'note', symbol: '▲', text: `${f.event}: ${f.message}`, color: COLOR.warn })
    }
  }

  return rows
}

// --- Entry point ----------------------------------------------------------

/** Build the panel for the active tab. */
export function renderDashboard(input: DashboardInput): DashboardView {
  let rows: Row[]
  switch (input.active) {
    case 'map':
      rows = mapSection(input)
      break
    case 'execution':
      rows = executionSection(input)
      break
    case 'intelligence':
      rows = intelligenceSection(input)
      break
    case 'analytics':
      rows = analyticsSection(input)
      break
    case 'sources':
      rows = sourcesSection(input)
      break
    case 'history':
      rows = historySection(input)
      break
    case 'guardian':
      rows = guardianSection(input)
      break
  }

  if (!input.started) {
    rows = [
      { kind: 'note', symbol: '○', text: 'Session start has not completed yet.', color: COLOR.dim },
      { kind: 'blank' },
      ...rows,
    ]
  }

  const off = (Object.keys(input.settings.enabled) as (keyof NexusSettings['enabled'])[]).filter(
    (id) => !input.settings.enabled[id],
  ).length

  return {
    tabs: TABS,
    active: input.active,
    rows,
    footer: `${input.graphStats.nodes} nodes · ${input.routing.length} decisions · ${off} module(s) off · /nexus help`,
  }
}

/** Format a `kv` row into one aligned line, for a plain-text rendering. */
export function formatRow(row: Row, columns: number): string {
  switch (row.kind) {
    case 'blank':
      return ''
    case 'heading':
      return row.text
    case 'kv':
      return `${row.label.padEnd(20)} ${row.value}`
    case 'text':
      return row.text
    case 'note':
      return `${row.symbol} ${row.text}`
    case 'bar':
      return `${row.label.padEnd(18)} ${bar(row.fraction, Math.max(8, Math.min(24, columns - 40)))} ${row.value}`
  }
}
