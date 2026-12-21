/**
 * NEXUS hooks module — the mod's entry point.
 *
 * This file is deliberately thin. All judgement lives in `../src/modules/*`
 * as pure functions, and this layer only translates between Claude Code's
 * events and those functions. Two reasons:
 *
 *  1. The pure core is testable without a session, which is the only thing
 *     that executes on a Claude Code older than 2.1.286 (ENVIRONMENT.md §3).
 *  2. `claude plugin validate` rejects a hooks module that passes `$` to an
 *     imported function. Keeping every `$` call in this file, written out in
 *     full, is what makes the mod analysable at all.
 *
 * Failure policy: every hook either returns `next(e)` or answers with the
 * engine's own default. A module that throws is skipped by the engine and the
 * session continues unchanged, which is the behaviour the brief asks for
 * ("modules must fail safely", "preserve original model and tool behaviour
 * when a module is disabled").
 */

import type { Register } from 'claude-code'

import { architectPrompt, summariseCorrections } from '../src/modules/prompt-architect.ts'
import { isResolvedModelId, modelTier, route, type RouteInput, type Tier } from '../src/modules/router.ts'
import { isSafetyFallback, safetyFallbackTargets } from '../src/kernel/models.ts'
import {
  inspectToolCall,
  summariseFindings,
  tighten,
  wantedDecision,
} from '../src/modules/guardian.ts'
import { critique, renderReport, summariseReport } from '../src/modules/critic.ts'
import {
  JOURNAL_SCHEMA_VERSION,
  checkJournalDirectory,
  entryMtime,
  formatBytes,
  makeRunId,
  nextFreeGeneration,
  isSegmentFileName,
  journalBase,
  journalPrompt,
  mayWrite,
  retentionReport,
  ringTotal,
  segmentFileName,
  serialiseSegment,
  sessionDirectory,
  sliceSince,
  summariseDelta,
  tombstone,
  type AnySegment,
  type CaptureOptions,
  type EndSegment,
  type JournalEntry,
  type JournalFinding,
  type JournalRouting,
  type JournalUsage,
  type SessionSegment,
  type TurnSegment,
} from '../src/modules/journal.ts'
import { applyCapture } from '../src/modules/journal.ts'
import {
  recordProvenance,
  renderProvenance,
  summariseProvenance,
  verify,
} from '../src/modules/verifier.ts'
import {
  addCheckpoint,
  checkpoint,
  contextHealth,
  digest,
  fileIndex,
  parseCheckpoints,
  renderContext,
  renderRecall,
} from '../src/modules/navigator.ts'
import { estimate, formatUsd } from '../src/modules/economist.ts'
import {
  assertReadOnlyGit,
  isReadOnlyGit,
  milestones,
  parseLog,
  parseNumstat,
  parseStatus,
  renderDiff,
  renderHistory,
  totalDelta,
  type HistoryView,
} from '../src/modules/timemachine.ts'
import { contextPressure, rateLimitPressure } from '../src/adapters/model.ts'
import { normalisePaneOpen } from '../src/adapters/ui.ts'
import {
  renderDashboard,
  TABS,
  bar,
  type Row,
  type TabKey,
} from '../src/modules/dashboard.ts'
import { isEnabled, mergeSettings, MODULE_IDS, type ModuleId } from '../src/kernel/settings.ts'
import {
  clearRecords,
  noteFailure,
  noteModelAnswered,
  noteModelRequested,
  noteModelSeen,
  noteModelDiverged,
  noteModelRejected,
  noteSafetyFallback,
  state,
  totalUsage,
  unavailableModels,
} from '../src/kernel/state.ts'

/** Key under which settings are persisted in the plugin's own store. */
const SETTINGS_KEY = 'settings'

/** A newline, written once so a string literal never has to carry an escape. */
const NEWLINE = String.fromCharCode(10)

/** Key under which Context Navigator checkpoints are persisted. */
const CHECKPOINTS_KEY = 'checkpoints'

/** The dashboard pane's id: used to open it and to recognise it when drawing. */
const PANE_ID = 'nexus'

/**
 * Which dashboard section is showing.
 *
 * A module-level variable rather than `$.state`, because losing the selected
 * tab on a hot reload during development costs nothing, and keeping it out of
 * `$.state` keeps the mod's declared state surface empty.
 */
let activeTab: TabKey = 'map'

/** Clamp a line so a single log entry cannot flood the transcript. */
function clip(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** Parse `/nexus` arguments into a verb and the rest. */
function parseArgs(args: string): { verb: string; rest: string } {
  const trimmed = args.trim()
  if (trimmed.length === 0) return { verb: 'status', rest: '' }
  const space = trimmed.indexOf(' ')
  if (space < 0) return { verb: trimmed.toLowerCase(), rest: '' }
  return { verb: trimmed.slice(0, space).toLowerCase(), rest: trimmed.slice(space + 1).trim() }
}

function isModuleId(value: string): value is ModuleId {
  return (MODULE_IDS as readonly string[]).includes(value)
}

function asTier(value: string): Tier | null {
  if (value === 'light' || value === 'balanced' || value === 'advanced') return value
  return null
}

/** The `/nexus status` report. Pure string building from current state. */
function renderStatus(): string {
  const lines: string[] = []
  lines.push('NEXUS status')
  lines.push('')

  if (!state.started) {
    lines.push('  session.start has not completed yet.')
  }
  if (state.settingsError !== null) {
    lines.push(`  ! settings could not be loaded (${state.settingsError}); defaults are in use.`)
    lines.push('')
  }
  // A repaired setting is reported, not applied silently: the user should know
  // their stored value was replaced and why.
  for (const note of state.settings.migrations ?? []) {
    lines.push(`  ! ${note}`)
  }
  if ((state.settings.migrations ?? []).length > 0) {
    lines.push(
      state.settingsRepaired
        ? '    The repair has been saved, so this will not be reported again.'
        : '    The repair could not be saved, so it will be reapplied next session.',
    )
    lines.push('    Run /nexus models for what this environment actually resolves.')
    lines.push('')
  }

  lines.push('  modules')
  for (const id of MODULE_IDS) {
    lines.push(`    ${state.settings.enabled[id] ? 'on ' : 'off'}  ${id}`)
  }

  lines.push('')
  lines.push('  router')
  lines.push(`    mode            ${state.settings.router.mode}`)
  lines.push(`    session model   ${state.sessionModel === '' ? '(unknown)' : state.sessionModel}`)
  lines.push(`    pinned tier     ${state.router.forcedTier ?? 'auto'}`)
  lines.push(`    decisions       ${state.routing.size}${state.routing.dropped > 0 ? ` (+${state.routing.dropped} dropped)` : ''}`)

  const switches = state.routing.all().filter((r) => r.action === 'switch').length
  lines.push(`    switches        ${switches}`)

  lines.push('')
  lines.push('  prompts')
  const found = state.prompts.all().filter((p) => p.changed).length
  const applied = state.prompts.all().filter((p) => p.applied).length
  lines.push(`    mode            ${state.settings.promptArchitect.mode}`)
  lines.push(`    seen            ${state.prompts.size}`)
  lines.push(`    found           ${found}  (corrections the Architect proposed)`)
  lines.push(`    applied         ${applied}  (corrections actually submitted)`)
  if (found > applied) {
    // A proposal must never read as an applied change.
    lines.push(`    not applied     ${found - applied}:`)
    for (const r of state.prompts.all().filter((x) => x.changed && !x.applied).slice(-3)) {
      lines.push(`      ${r.notAppliedReason ?? 'reason not recorded'}`)
    }
  }

  const totals = totalUsage(state.usage.all())
  lines.push('')
  lines.push('  tokens (this session, as the API reported them)')
  lines.push(`    requests        ${totals.requests}`)
  lines.push(`    input           ${totals.input}`)
  lines.push(`    output          ${totals.output}`)
  lines.push(`    cache read      ${totals.cacheRead}`)
  lines.push(`    cache write     ${totals.cacheWrite}`)
  for (const [model, bucket] of Object.entries(totals.byModel)) {
    lines.push(`      ${model}: ${bucket.requests} req, ${bucket.input} in, ${bucket.output} out`)
  }

  lines.push('')
  lines.push('  guardian')
  const denied = state.findings.all().filter((f) => f.outcome === 'denied').length
  const asked = state.findings.all().filter((f) => f.outcome === 'asked').length
  lines.push(`    calls flagged   ${state.findings.size}`)
  lines.push(`    refused         ${denied}  (critical: the call never ran)`)
  lines.push(`    sent to prompt  ${asked}  (warning: Claude Code asked before running it)`)
  if (asked > 0) {
    // A call sent to the permission prompt with no one to answer it does not
    // run either. Saying only "refused 0" would read as though Guardian had
    // stood by while it happened.
    lines.push('      A call sent to the prompt does not run unless it is approved,')
    lines.push('      and in a session with no one to ask it is not run at all.')
  }
  const ruleCounts = new Map<string, number>()
  for (const record of state.findings.all()) {
    for (const f of record.findings) ruleCounts.set(f.rule, (ruleCounts.get(f.rule) ?? 0) + 1)
  }
  for (const [rule, n] of [...ruleCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    lines.push(`      ${rule}: ${n}`)
  }

  if (state.failures.size > 0) {
    lines.push('')
    lines.push(`  ! ${state.failures.size} hook failure(s) this session:`)
    for (const f of state.failures.all().slice(-5)) {
      lines.push(`    ${f.event}: ${clip(f.message, 120)}`)
    }
  }

  return lines.join('\n')
}

/**
 * The `/nexus models` report.
 *
 * Exists because the router's model ids are environment-specific and cannot be
 * guessed. Everything here is observed: the engine's own resolved model, the
 * models NEXUS asked for, and the models that actually answered. Nothing is
 * read from a catalogue.
 */
function renderModels(): string {
  const lines: string[] = ['NEXUS models', '']

  lines.push('  session model   ' + (state.sessionModel === '' ? '(unknown)' : state.sessionModel))
  lines.push('')
  lines.push('  configured tiers')

  const tiers: [string, string][] = [
    ['light', state.settings.router.lightModel],
    ['balanced', state.settings.router.balancedModel],
    ['advanced', state.settings.router.advancedModel],
  ]
  for (const [tier, model] of tiers) {
    const ok = isResolvedModelId(model)
    lines.push('    ' + tier.padEnd(9) + ' ' + model + (ok ? '' : '   <-- NOT a resolved id; the router will not use it'))
  }

  if (tiers.some(([, model]) => !isResolvedModelId(model))) {
    lines.push('')
    lines.push('  A tier set to an alias (haiku, sonnet, opus) cannot be used:')
    lines.push('  turn.step rejects an alias as an unrecognised model, the step')
    lines.push('  fails, and the engine falls back. Set a resolved id instead.')
  }

  lines.push('')
  if (state.router.models.size === 0) {
    lines.push('  nothing observed yet; send a prompt')
  } else {
    lines.push('  observed this session')
    const sorted = [...state.router.models.entries()].sort((a, b) => b[1].lastAt - a[1].lastAt)
    for (const [model, obs] of sorted) {
      const flags: string[] = []
      if (obs.requested > 0) flags.push('asked ' + obs.requested + 'x')
      if (obs.answered > 0) flags.push('answered ' + obs.answered + 'x')
      if (obs.safetyFallbacks > 0) flags.push('safety fallback ' + obs.safetyFallbacks + 'x')
      if (obs.diverged > 0 && !obs.unavailable) flags.push('diverged ' + obs.diverged + 'x')
      if (obs.unavailable) flags.push('SET ASIDE')
      lines.push('    ' + model.padEnd(28) + (flags.length === 0 ? 'seen' : flags.join(', ')))
      if (obs.note !== null) lines.push('      ' + obs.note)
    }
  }

  const unusable = [...state.router.models.entries()].filter(([, o]) => o.unavailable)
  if (unusable.length > 0) {
    lines.push('')
    lines.push('  NEXUS has set aside ' + unusable.length + ' model(s) this session, so it will not')
    lines.push('  repeat a switch that did not work. /nexus clear resets this.')
  }

  const safety = [...state.router.models.entries()].filter(([, o]) => o.safetyFallbacks > 0)
  if (safety.length > 0) {
    lines.push('')
    lines.push('  A safety classifier re-ran a request on a fallback model. That is a')
    lines.push('  judgement about the request content, not the model, so these stay in use:')
    for (const [model] of safety) {
      const targets = safetyFallbackTargets(model)
      lines.push('    ' + model + (targets.length > 0 ? '  (documented fallbacks: ' + targets.join(', ') + ')' : ''))
    }
  }

  lines.push('')
  lines.push('  To discover the id behind an alias in this environment, run:')
  lines.push('    claude -p "Say OK" --model haiku --output-format json')
  lines.push('  and read modelUsage[].canonicalModel from the result.')

  return lines.join(NEWLINE)
}

/**
 * The `/nexus graph` report.
 *
 * Observed and inferred counts are reported separately and the inferred
 * relationships are listed with their basis, because the brief requires an
 * inference to be presented as an inference.
 */
function renderGraph(): string {
  const stats = state.graph.stats()
  const lines: string[] = ['NEXUS neural workspace', '']

  if (!isEnabled(state.settings, 'workspace')) {
    lines.push('  The workspace module is off, so no graph is being built.')
    lines.push('  Turn it on with:  /nexus on workspace')
    return lines.join('\n')
  }

  lines.push(`  nodes            ${stats.nodes}${stats.evictedNodes > 0 ? ` (+${stats.evictedNodes} evicted)` : ''}`)
  lines.push(`  edges            ${stats.edges}${stats.evictedEdges > 0 ? ` (+${stats.evictedEdges} evicted)` : ''}`)
  lines.push(`  observed edges   ${stats.observedEdges}   (an event stated the relationship)`)
  lines.push(`  inferred edges   ${stats.inferredEdges}   (NEXUS correlated it; may be wrong)`)
  lines.push(`  secrets removed  ${stats.redactions}`)

  lines.push('')
  lines.push('  nodes by kind')
  for (const [kind, n] of Object.entries(stats.byKind).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))) {
    lines.push(`    ${String(kind).padEnd(10)} ${n}`)
  }

  if (stats.edges > 0) {
    lines.push('')
    lines.push('  relationships')
    for (const [kind, n] of Object.entries(stats.byEdgeKind).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))) {
      lines.push(`    ${String(kind).padEnd(14)} ${n}`)
    }
  }

  const inferred = state.graph.edges().filter((edge) => edge.provenance === 'inferred')
  if (inferred.length > 0) {
    lines.push('')
    lines.push('  inferred relationships, and why NEXUS believes them')
    const seen = new Set<string>()
    for (const edge of inferred) {
      if (seen.has(edge.basis)) continue
      seen.add(edge.basis)
      const from = state.graph.node(edge.from)
      const to = state.graph.node(edge.to)
      lines.push(`    ${from?.kind ?? '?'} --${edge.kind}--> ${to?.kind ?? '?'}`)
      lines.push(`      basis: ${edge.basis}`)
    }
  }

  const timeline = state.graph.timeline()
  if (timeline.length > 0) {
    lines.push('')
    lines.push('  most recent activity')
    for (const entry of timeline.slice(-8)) {
      lines.push(`    ${String(entry.kind).padEnd(9)} ${clip(entry.label, 70)}`)
    }
  }

  lines.push('')
  lines.push('  /nexus export  writes the full graph, with every basis, to nexus-session.json')
  return lines.join('\n')
}

/** The `/nexus perms` report: what this mod can reach, and what it uses it for. */
function renderPermissions(): string {
  return [
    'NEXUS module permissions',
    '',
    '  A mod runs with your full user permissions and is not sandboxed. What',
    '  NEXUS actually calls, and why:',
    '',
    '    $.command.register     add the /nexus command',
    '    $.fs.write             /nexus export, and journal segments when the',
    '                           journal is on (it is off by default)',
    '    $.fs.list              list this session\'s own journal directory, for',
    '                           /nexus journal; read-only, journal only',
    '    $.session.id           name the journal directory after Claude Code\'s',
    '                           own session id; journal only',
    '    $.session.model        read the session model, to route relative to it',
    '    $.session.root         resolve the project root',
    '    $.session.usage        read plan-limit pressure, to avoid escalating near a cap',
    '    $.store.get/set/delete persist settings and session records',
    '    $.ui.ask               confirm a prompt rewrite, and confirm /nexus clear',
    '    $.ui.log               show decisions in the transcript',
    '    $.ui.open/close        open and close the dashboard pane',
    '    $.ui.resolve           get the elements this surface can draw',
    '    $.ui.invalidate        redraw the pane when its data changes',
    '    $.process.run          READ-ONLY git queries, for Time Machine only',
    '',
    '  That is the complete list, and it is mechanically checkable rather than',
    '  a promise: run',
    '',
    '    claude plugin validate <this plugin directory>',
    '',
    '  and compare its `calls:` line with the list above. Anything NEXUS could',
    '  reach would appear there.',
    '',
    '  Not present, and therefore impossible: $.http.fetch (no network of any',
    '  kind), $.telemetry (no analytics), $.prompt.submit (NEXUS never starts a',
    '  turn by itself), $.env.set (never mutates your environment).',
    '',
    `  About the journal, the only thing NEXUS writes that outlives a session:`,
    '',
    `    It is ${state.settings.journal.enabled ? 'ON' : 'OFF (the default)'}. While off, nothing is written to disk at all.`,
    '    While on, each turn appends one file that is written once and never',
    '    rewritten, holding that turn\'s prompt record, routing decisions, tool',
    '    activity, token usage and graph delta.',
    `    Directory: ${journalBase(state.settings.journal.directory, state.projectRoot)}`,
    `    Secrets are redacted before a segment is written: ${state.settings.guardian.redactSecrets ? 'yes' : 'NO — turn /nexus redact on'}`,
    `    Prompt and result text: ${state.settings.workspace.storeContent ? 'included' : 'not written (metadata only)'}`,
    '',
    '    NEXUS cannot delete a journal file. The mods filesystem surface is',
    '    read, write, list, exists, stat and ancestors — there is no remove.',
    '    /nexus journal erase overwrites each segment\'s contents with a',
    '    tombstone, which removes the text; the empty files and the directory',
    '    are yours to delete, and /nexus journal prints the path.',
    '',
    '  About $.process.run, the one subprocess capability:',
    '',
    '    Only Time Machine uses it, it is OFF by default, and the commands it',
    '    can build are a closed set: git status, log, diff, show and rev-parse.',
    '    There is no reset, checkout, clean, restore, rebase, push, commit or',
    '    rm. Those are not constructable, so NEXUS cannot alter your repository',
    '    even if it were asked to. A commit reference or path is pattern-checked',
    '    and passed after a -- separator, so neither can become a flag.',
    '',
    `  Secret redaction: ${state.settings.guardian.redactSecrets ? 'on' : 'OFF'} for stored records`,
    `  Tool-result redaction: ${state.settings.guardian.redactToolResults ? 'on' : 'off (default: results are left intact)'}`,
    `  Graph retention: ${state.settings.workspace.retentionDays} day(s)`,
    `  Store prompt/result text: ${state.settings.workspace.storeContent ? 'yes' : 'no (metadata only)'}`,
  ].join('\n')
}

/** Export the session's records as JSON. Pure; the caller writes the file. */
// ------------------------------------------------------------------ journal
/*
 * The journal's writes are planned here and performed in the hooks.
 *
 * `claude plugin validate` refuses a hooks module that hands `$` to an
 * imported function, so every `$.fs.write` stays at its call site and these
 * helpers only decide *what* to write. They also leave the bookkeeping alone:
 * a plan is not a write, and `commitJournalWrite` is called only once a write
 * has actually resolved. A failed write must not advance the segment index.
 */

interface JournalPlan {
  path: string
  text: string
  bytes: number
  /** A line for the transcript, when the user asked to be told. */
  summary: string
}

/** The capture rules in force, read once per plan. */
function captureOptions(): CaptureOptions {
  return {
    storeContent: state.settings.workspace.storeContent,
    redactSecrets: state.settings.guardian.redactSecrets,
  }
}

/** True when the journal may write at all. */
function journalActive(): boolean {
  return state.settings.journal.enabled && state.journal.stoppedBecause === null
}

/**
 * Size a planned segment and refuse it if the session budget cannot take it.
 *
 * Refusing here rather than after the write is what keeps `maxSessionBytes` a
 * ceiling instead of a figure the journal notices it has passed.
 */
function planSegment(path: string, segment: AnySegment, summary: string): JournalPlan | null {
  const text = serialiseSegment(segment)
  // The budget counts bytes on disk, and a segment is written as UTF-8.
  const bytes = utf8Length(text)
  const verdict = mayWrite(
    { bytesWritten: state.journal.bytesWritten, maxSessionBytes: state.settings.journal.maxSessionBytes },
    bytes,
  )
  if (!verdict.ok) {
    state.journal.stoppedBecause = verdict.reason
    return null
  }
  return { path, text, bytes, summary }
}

/**
 * Byte length of a string in UTF-8, without TextEncoder.
 *
 * The mods runtime is not Node and the generated declarations do not promise
 * `TextEncoder`, so the length is counted from code points rather than assumed
 * available. Surrogate pairs are counted once, as the four bytes they are.
 */
function utf8Length(text: string): number {
  let bytes = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code < 0x10000) bytes += 3
    else bytes += 4
  }
  return bytes
}

/** Record a write that actually happened. */
function commitJournalWrite(plan: JournalPlan): void {
  state.journal.nextIndex += 1
  state.journal.segments += 1
  state.journal.bytesWritten += plan.bytes
  state.journal.lastError = null
}

/**
 * The session segment, written once before any turn.
 *
 * `taken` is the directory names already in the journal base, so a reused
 * session id gets its own generation instead of overwriting an earlier run.
 */
function planSessionSegment(
  sessionId: string,
  cwd: string,
  surface: string | null,
  taken: readonly string[],
): JournalPlan | null {
  if (!journalActive()) return null

  const base = journalBase(state.settings.journal.directory, state.projectRoot)
  const generation = nextFreeGeneration(taken, sessionId, state.journal.generation)
  if (generation < 0) {
    state.journal.stoppedBecause = 'this session id already has too many directories to pick a free one'
    return null
  }
  state.journal.generation = generation
  /*
   * Mint the run nonce before the first path is built.
   *
   * Every file this run writes carries it, so no other run can produce
   * the same path — which is how the write-once invariant survives
   * without an atomic create, which the mods filesystem API does not
   * offer.
   */
  if (state.journal.runId === '') state.journal.runId = makeRunId()

  const dir = sessionDirectory(base, sessionId, generation)
  state.journal.sessionId = sessionId
  state.journal.directory = dir

  const modules: Record<string, boolean> = {}
  for (const id of MODULE_IDS) modules[id] = state.settings.enabled[id]

  const segment: SessionSegment = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'session',
    index: state.journal.nextIndex,
    sessionId,
    at: Date.now(),
    cwd,
    projectRoot: state.projectRoot,
    sessionModel: state.sessionModel,
    surface,
    modules,
    capture: {
      storeContent: state.settings.workspace.storeContent,
      redactSecrets: state.settings.guardian.redactSecrets,
      perStep: state.settings.journal.perStep,
      maxNodes: state.settings.workspace.maxNodes,
    },
  }

  const guarded = applyCapture(segment, captureOptions())
  const path = `${dir}/${segmentFileName(segment.index, 'session', undefined, state.journal.runId)}`
  return planSegment(path, guarded.value, `journal: recording to ${dir}`)
}

/**
 * A turn segment: everything produced since the last flush.
 *
 * Returns null when there is nothing new, so an empty turn does not leave an
 * empty file behind.
 */
function planTurnSegment(turnId: string, partial: boolean): JournalPlan | null {
  if (!journalActive() || !state.journal.active) return null

  const delta = state.graph.since(state.journal.graphSequence)
  const routing = sliceSince(state.routing, state.journal.flushed.routing)
  const usage = sliceSince(state.usage, state.journal.flushed.usage)
  const prompts = sliceSince(state.prompts, state.journal.flushed.prompts)
  const findings = sliceSince(state.findings, state.journal.flushed.findings)

  const nothingNew =
    delta.nodes.length === 0 &&
    delta.edges.length === 0 &&
    routing.items.length === 0 &&
    usage.items.length === 0 &&
    prompts.items.length === 0 &&
    findings.items.length === 0
  if (nothingNew) return null

  const options = captureOptions()

  const journalRouting: JournalRouting[] = routing.items.map((r) => ({
    turnId: r.turnId,
    stepIndex: r.stepIndex,
    engineResolved: r.engineResolved,
    requested: r.requested,
    actual: r.actual,
    tier: String(r.tier),
    action: r.action,
    reason: r.reason,
    expectation: String(r.expectation),
    outcome: r.outcome,
    at: r.at,
  }))

  const journalUsage: JournalUsage[] = usage.items.map((u) => ({
    turnId: u.turnId,
    stepIndex: u.stepIndex,
    model: u.model,
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens,
    at: u.at,
  }))

  const journalFindings: JournalFinding[] = findings.items.map((f) => ({
    tool: f.tool,
    findings: f.findings.map((x) => ({ rule: x.rule, severity: x.severity, message: x.message })),
    outcome: f.outcome,
    at: f.at,
    correlatedTurnId: f.correlatedTurnId ?? null,
  }))

  const segment: TurnSegment = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'turn',
    index: state.journal.nextIndex,
    sessionId: state.journal.sessionId,
    at: Date.now(),
    turnId,
    partial,
    // The newest prompt in the slice is this turn's; earlier ones belong to
    // turns already flushed and are carried so nothing is lost.
    prompt: prompts.items.length === 0 ? null : journalPrompt(prompts.items[prompts.items.length - 1]!, options),
    routing: journalRouting,
    usage: journalUsage,
    findings: journalFindings,
    graph: {
      nodes: [...delta.nodes],
      edges: [...delta.edges],
      sequence: delta.sequence,
      evictedNodes: delta.evictedNodes,
      evictedEdges: delta.evictedEdges,
    },
    dropped: {
      routing: routing.lost,
      usage: usage.lost,
      prompts: prompts.lost,
      findings: findings.lost,
    },
  }

  const guarded = applyCapture(segment, options)
  const path = `${state.journal.directory}/${segmentFileName(segment.index, 'turn', turnId, state.journal.runId)}`
  const plan = planSegment(path, guarded.value, `journal: ${summariseDelta(delta.nodes, delta.edges)}`)
  if (plan === null) return null

  /*
   * Advance the watermarks now, as part of the plan.
   *
   * Deliberate: if the write fails, these records are NOT retried into a later
   * segment. Retrying would mean the same node appearing in two segments under
   * one id, and a reader would have to decide which to believe. A gap that the
   * reader can see and report is better than a duplicate it cannot.
   */
  state.journal.graphSequence = delta.sequence
  state.journal.flushed = {
    routing: ringTotal(state.routing),
    usage: ringTotal(state.usage),
    prompts: ringTotal(state.prompts),
    findings: ringTotal(state.findings),
  }

  return plan
}

/** The end segment. Its absence is how a reader knows a session was cut off. */
function planEndSegment(reason: string): JournalPlan | null {
  if (!state.settings.journal.enabled || !state.journal.active) return null

  const segment: EndSegment = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'end',
    index: state.journal.nextIndex,
    sessionId: state.journal.sessionId,
    at: Date.now(),
    reason,
    totals: {
      turns: state.routing.size === 0 ? 0 : new Set(state.routing.all().map((r) => r.turnId)).size,
      segments: state.journal.segments,
      bytes: state.journal.bytesWritten,
    },
    stoppedBecause: state.journal.stoppedBecause,
  }

  const path = `${state.journal.directory}/${segmentFileName(segment.index, 'end', undefined, state.journal.runId)}`
  /*
   * The end segment is written even when the budget is spent: it is a few
   * hundred bytes and it is the difference between a reader knowing the
   * session ended and having to assume it crashed.
   */
  const text = serialiseSegment(segment)
  return { path, text, bytes: utf8Length(text), summary: 'journal: closed' }
}

/** What `/nexus journal` prints. */
function renderJournal(entries: readonly JournalEntry[] | null, listError: string | null): string {
  const j = state.settings.journal
  const r = state.journal
  const lines: string[] = ['NEXUS journal', '']

  lines.push(`  enabled         ${j.enabled ? 'yes' : 'no'}`)
  if (!j.enabled) {
    lines.push('')
    lines.push('  Nothing is written to disk. Turn it on with:')
    lines.push('    /nexus journal on')
    lines.push('')
    lines.push('  It records this session — prompts, routing, tool calls, token')
    lines.push('  usage and the knowledge graph — as one file per turn, so a')
    lines.push('  reader outside Claude Code can rebuild it.')
    return lines.join(NEWLINE)
  }

  lines.push(`  directory       ${r.directory === '' ? journalBase(j.directory, state.projectRoot) : r.directory}`)
  lines.push(`  session id      ${r.sessionId === '' ? '(not started)' : r.sessionId}`)
  if (r.generation > 0) {
    lines.push(`  stream          ${r.generation} (a /nexus clear starts a new one)`)
  }
  lines.push(`  segments        ${r.segments} written this session`)
  lines.push(`  bytes           ${formatBytes(r.bytesWritten)} of ${formatBytes(j.maxSessionBytes)}`)
  lines.push(`  per step        ${j.perStep ? 'yes' : 'no (one segment per completed turn)'}`)
  lines.push(`  content         ${state.settings.workspace.storeContent ? 'prompt and result text included' : 'metadata only'}`)
  lines.push(`  redaction       ${state.settings.guardian.redactSecrets ? 'on' : 'OFF — secrets are not removed'}`)

  if (r.stoppedBecause !== null) {
    lines.push('')
    lines.push(`  ! stopped: ${r.stoppedBecause}`)
  }
  if (r.lastError !== null) {
    lines.push(`  ! last write failed: ${r.lastError}`)
  }

  lines.push('')
  if (listError !== null) {
    lines.push(`  on disk         could not be read (${listError})`)
  } else if (entries === null) {
    lines.push('  on disk         not checked')
  } else {
    const report = retentionReport(entries, Date.now(), j.retentionDays)
    lines.push(`  on disk         ${report.total} segment(s), ${formatBytes(report.totalBytes)}`)
    lines.push(`  retention       ${j.retentionDays} day(s)`)
    if (report.unknownAge.length > 0) {
      lines.push(
        `  age             unknown for ${report.unknownAge.length} segment(s): this build's directory listing carries no modification time`,
      )
    }
    if (report.stale.length > 0) {
      lines.push(`  stale           ${report.stale.length} segment(s), ${formatBytes(report.staleBytes)}`)
      lines.push('')
      lines.push('  NEXUS cannot delete a file: the mods filesystem API has read,')
      lines.push('  write, list, exists, stat and ancestors, and no remove. So:')
      lines.push('    /nexus journal erase   overwrite segment contents with a tombstone')
      lines.push(`    then remove the directory yourself: ${r.directory}`)
    }
  }

  lines.push('')
  lines.push('  /nexus journal on|off      enable or disable persistence')
  lines.push('  /nexus journal where       print the directory')
  lines.push('  /nexus journal dir <path>  write every session to one fixed place')
  lines.push('  /nexus journal retention n report segments older than n days')
  lines.push('  /nexus journal erase       overwrite every segment in this session')
  return lines.join(NEWLINE)
}

function renderExport(): string {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      sessionModel: state.sessionModel,
      settings: state.settings,
      routing: state.routing.all(),
      usage: state.usage.all(),
      prompts: state.prompts.all(),
      findings: state.findings.all(),
      graph: state.graph.toJSON(),
      collector: state.collector.stats(),
      failures: state.failures.all(),
      dropped: {
        routing: state.routing.dropped,
        usage: state.usage.dropped,
        prompts: state.prompts.dropped,
        findings: state.findings.dropped,
      },
    },
    null,
    2,
  )
}

const HELP = [
  'NEXUS — development cockpit',
  '',
  '  /nexus                 show status',
  '  /nexus help            this message',
  '  /nexus dashboard [tab] open Mission Control (map, execution, intelligence,',
  '                         analytics, sources, history, guardian)',
  '  /nexus close           close the dashboard pane',
  '  /nexus graph           the session knowledge graph: nodes, edges, provenance',
  '  /nexus critic          check the last answer against the session record',
  '  /nexus sources         classify the last answer against what was read',
  '  /nexus history         session milestones and read-only git state',
  '  /nexus diff <path>     the uncommitted diff for one file',
  '  /nexus context         context health, session digest, file index',
  '  /nexus checkpoint [l]  save a checkpoint you can read back after compaction',
  '  /nexus recall [label]  read a checkpoint back',
  '  /nexus cost            measured tokens, and a cost figure if one is meaningful',
  '  /nexus plan <p>        how you are billed: api | subscription | unknown',
  '  /nexus models          configured tier models, and what actually ran',
  '  /nexus perms           what NEXUS can reach and what it uses it for',
  '',
  '  /nexus on <module>     enable a module',
  '  /nexus off <module>    disable a module',
  '  /nexus mode <mode>     routing mode: fast | balanced | quality | manual',
  '  /nexus prompt <mode>   prompt mode: auto | review | confirm | off',
  '  /nexus model <tier>    pin a tier: light | balanced | advanced | auto',
  '',
  '  /nexus journal         the persistent journal: status, and what is on disk',
  '  /nexus journal on|off  record each completed turn to disk (off by default)',
  '  /nexus journal dir <p> write every session to one fixed absolute path',
  '  /nexus journal erase   overwrite this session' + String.fromCharCode(39) + 's segments with tombstones',
  '  /nexus content on|off  whether prompt and answer TEXT is recorded at all',
  '  /nexus export          write this session\'s records to nexus-session.json',
  '  /nexus clear           erase locally stored records for this session',
  '',
  `  modules: ${MODULE_IDS.join(', ')}`,
].join('\n')

export const register: Register = (on) => {
  // ---------------------------------------------------------------- session
  on('session.start', async ($, e, next) => {
    try {
      const stored = await $.store.get(SETTINGS_KEY)
      state.settings = mergeSettings(stored)
      state.settingsError = null
    } catch (error) {
      // A store failure must not stop the session: fall back to defaults.
      state.settings = mergeSettings(undefined)
      state.settingsError = error instanceof Error ? error.message : String(error)
      noteFailure('session.start/store.get', error)
    }

    /*
     * Write a repair back once, rather than repairing the same broken value on
     * every session for the rest of time. Observed live: settings saved before
     * the alias fix still held `"haiku"`, so every single session re-reported
     * the same three migrations.
     *
     * `migrations` is a report about this load, not a setting, so it is left
     * out of what is stored. Only a load that actually changed something
     * writes, so an ordinary session still performs no extra store write.
     */
    if ((state.settings.migrations ?? []).length > 0) {
      try {
        const { migrations: _report, ...toStore } = state.settings
        await $.store.set(SETTINGS_KEY, toStore)
        state.settingsRepaired = true
      } catch (error) {
        // The in-memory repair still stands; only persistence failed.
        noteFailure('session.start/store.set(repair)', error)
      }
    }

    try {
      state.sessionModel = await $.session.model()
    } catch (error) {
      noteFailure('session.start/session.model', error)
    }

    try {
      state.projectRoot = await $.session.root()
    } catch (error) {
      noteFailure('session.start/session.root', error)
    }

    state.started = true

    /*
     * Open the journal, if the user has turned it on.
     *
     * After the settings load, so the stored `enabled` is what decides, and
     * before the collector records the session, so a session segment is always
     * the first file in the directory.
     *
     * Every step is guarded separately. A journal that cannot start must leave
     * the session completely unaffected — it is a recording device, and a
     * recording device that breaks the thing it records is worse than none.
     */
    if (state.settings.journal.enabled) {
      let sessionId = ''
      try {
        sessionId = await $.session.id()
      } catch (error) {
        noteFailure('session.start/session.id', error)
        state.journal.stoppedBecause = 'the session id could not be read'
      }

      if (sessionId !== '') {
        /*
         * Which session directories already exist.
         *
         * A missing base directory is the normal first run rather than a
         * failure: the call rejects and an empty list is exactly right.
         */
        let taken: string[] = []
        try {
          const base = journalBase(state.settings.journal.directory, state.projectRoot)
          taken = (await $.fs.list(base)).map((entry) => entry.name)
        } catch {
          taken = []
        }

        const plan = planSessionSegment(sessionId, e.cwd, e.surface ?? null, taken)
        if (plan !== null) {
          try {
            await $.fs.write(plan.path, plan.text)
            commitJournalWrite(plan)
            state.journal.active = true
            await $.ui.log(plan.summary)
          } catch (error) {
            // Not fatal, and not retried: a journal that cannot be written is
            // reported and switched off for the session.
            noteFailure('session.start/journal', error)
            state.journal.lastError = error instanceof Error ? error.message : String(error)
            state.journal.stoppedBecause = 'the first segment could not be written'
          }
        }
      }
    }

    // Apply the loaded workspace settings to the graph, then record the
    // session as the graph's root node.
    if (isEnabled(state.settings, 'workspace')) {
      try {
        state.graph.configure({
          maxNodes: state.settings.workspace.maxNodes,
          storeContent: state.settings.workspace.storeContent,
          redactSecrets: state.settings.guardian.redactSecrets,
        })
        state.collector.onSessionStart({
          cwd: state.projectRoot,
          model: state.sessionModel,
          surface: e.surface,
          at: Date.now(),
        })
      } catch (error) {
        noteFailure('session.start/collector', error)
      }
    }

    // Registered last, and guarded: $.command.register throws on a name
    // collision, and a throwing hook is skipped, which would abandon
    // everything after it.
    try {
      await $.command.register({
        name: 'nexus',
        description: 'NEXUS cockpit: status, module toggles, routing mode, export',
        argumentHint: '[dashboard|status|graph|help|perms|on|off|mode|prompt|model|journal|export|clear]',
        immediate: true,
      })
    } catch (error) {
      noteFailure('session.start/command.register', error)
    }

    return next(e)
  })

  // ----------------------------------------------------------------- prompt
  on('prompt.submit', async ($, e, next) => {
    // Routing needs the prompt text even when the Architect is off.
    state.lastPromptText = e.text

    /**
     * Record the prompt in the graph. Called once, on every path, just before
     * the turn is handed on, so the graph always holds the prompt the user
     * actually submitted.
     *
     * `changed` says the Architect found something to correct; `applied` says
     * the correction was submitted. They differ whenever the user declines in
     * `confirm` mode, or when there is nobody to ask.
     */
    const recordPrompt = (
      text: string,
      changed: boolean,
      corrections: number,
      applied: boolean,
    ): void => {
      if (!isEnabled(state.settings, 'workspace')) return
      try {
        state.collector.onPrompt({
          text,
          at: Date.now(),
          ...(e.turnId === undefined ? {} : { turnId: e.turnId }),
          changed,
          corrections,
          applied,
        })
      } catch (error) {
        noteFailure('prompt.submit/collector', error)
      }
    }

    /**
     * Record a prompt the Architect did not examine.
     *
     * Still counted, so `seen` means "prompts submitted" on every path and
     * cannot quietly under-report while the module is off.
     */
    const recordUnexamined = (why: string): void => {
      state.prompts.push({
        at: Date.now(),
        changed: false,
        applied: false,
        corrections: [],
        hints: [],
        originalLength: e.text.length,
        revisedLength: e.text.length,
        skipped: why,
      })
      recordPrompt(e.text, false, 0, false)
    }

    if (!isEnabled(state.settings, 'promptArchitect')) {
      recordUnexamined('the module is off')
      return next(e)
    }

    const mode = state.settings.promptArchitect.mode
    if (mode === 'off') {
      recordUnexamined('the mode is off')
      return next(e)
    }

    let result
    try {
      result = architectPrompt(e.text, { minLength: state.settings.promptArchitect.minLength })
    } catch (error) {
      noteFailure('prompt.submit/architect', error)
      // The prompt still happened, so it is still counted.
      recordUnexamined('the Architect failed on this prompt')
      return next(e)
    }

    const record: {
      at: number
      changed: boolean
      applied: boolean
      notAppliedReason?: string
      corrections: typeof result.corrections
      hints: typeof result.hints
      originalLength: number
      revisedLength: number
      skipped?: string
    } = {
      at: Date.now(),
      changed: result.changed,
      // Settled by `finish` below, once it is known what was submitted.
      applied: false,
      corrections: result.corrections,
      hints: result.hints,
      originalLength: e.text.length,
      revisedLength: result.text.length,
    }
    if (result.skipped !== undefined) record.skipped = result.skipped

    /**
     * Store the record and the graph node, then let the caller hand the turn
     * on. Every path that decides whether the correction was applied runs
     * before this, so the session ledger and the graph both record what was
     * really submitted rather than what the Architect proposed.
     */
    const finish = (applied: boolean, reason?: string) => {
      record.applied = applied
      if (!applied && reason !== undefined) record.notAppliedReason = reason
      state.prompts.push(record)
      recordPrompt(e.text, result.changed, result.corrections.length, applied)
    }

    // Structural observations are surfaced but never applied.
    for (const hint of result.hints) {
      await $.ui.log(`prompt: ${hint.message}`)
    }

    if (!result.changed) {
      finish(false, 'nothing to correct')
      return next(e)
    }

    if (mode === 'confirm') {
      let answer = 'Send original'
      let declined = 'you chose to send the original'
      try {
        answer = await $.ui.ask(
          `NEXUS rewrote your prompt (${summariseCorrections(result.corrections)}).\n\nbefore: ${clip(e.text)}\nafter:  ${clip(result.text)}`,
          ['Send corrected', 'Send original'],
        )
      } catch {
        /*
         * Dismissed, or a run with nobody to ask (`claude -p`, or any hook with
         * no attached UI). Either way the prompt goes through exactly as typed:
         * a rewrite the user never saw must not be applied on their behalf.
         */
        answer = 'Send original'
        declined = 'no one was available to confirm, so the prompt was sent as typed'
      }
      if (answer !== 'Send corrected') {
        finish(false, declined)
        return next(e)
      }
      finish(true)
      state.lastPromptText = result.text
      return next({ ...e, text: result.text })
    }

    if (mode === 'review') {
      await $.ui.log(`prompt corrected (${summariseCorrections(result.corrections)})`)
      await $.ui.log(`  before: ${clip(e.text)}`)
      await $.ui.log(`  after:  ${clip(result.text)}`)
    }

    finish(true)
    state.lastPromptText = result.text
    return next({ ...e, text: result.text })
  })

  // ------------------------------------------------------------------- turn
  on('turn.start', async ($, e, next) => {
    // Read plan-limit pressure once per turn. The plain usage() call is
    // documented as costing nothing.
    try {
      const usage = await $.session.usage()
      state.router.rateLimitPressure = rateLimitPressure(usage)
      state.router.contextPressure = contextPressure(usage)
    } catch (error) {
      noteFailure('turn.start/session.usage', error)
    }

    state.currentTurnId = e.turnId

    if (isEnabled(state.settings, 'workspace')) {
      try {
        state.collector.onTurnStart({ turnId: e.turnId, text: e.text, at: Date.now() })
      } catch (error) {
        noteFailure('turn.start/collector', error)
      }
    }

    return next(e)
  })

  /*
   * One `turn.step` hook serves both the router and the token accounting.
   * Registering the event twice without a matcher is refused by the engine
   * ("is registered twice without a matcher"), so the two concerns share a
   * hook and each checks its own module toggle.
   *
   * A streaming event: the hook is an async generator and forwards the
   * response with `yield*`.
   */
  on('turn.step', async function* ($, e, next) {
    let event = e

    if (isEnabled(state.settings, 'router')) {
      try {
        const input: RouteInput = {
          text: state.lastPromptText,
          turnId: e.turnId,
          requestedModel: e.model,
          sessionModel: state.sessionModel === '' ? e.model : state.sessionModel,
          stepIndex: e.index,
          lastSwitch: state.router.lastSwitch,
          lastTier: state.router.lastTier,
          rateLimitPressure: state.router.rateLimitPressure,
          isSubagent: e.agentId !== undefined,
          forcedTier: state.router.forcedTier,
          unavailableModels: unavailableModels(),
          turnModel: state.router.turnModel,
          config: {
            mode: state.settings.router.mode,
            lightModel: state.settings.router.lightModel,
            balancedModel: state.settings.router.balancedModel,
            advancedModel: state.settings.router.advancedModel,
            neverDowngradeBelowSession: state.settings.router.neverDowngradeBelowSession,
            minStepsBetweenSwitches: state.settings.router.minStepsBetweenSwitches,
          },
        }

        const decision = route(input)

        const switching = decision.action === 'switch' && decision.model !== null

        /*
         * Three models, recorded separately.
         *
         * `engineResolved` is what the engine was going to use, `requested` is
         * what NEXUS asked for, and `actual` is filled in from the response's
         * own usage once it arrives. The outcome starts `pending` because at
         * this point nothing is known: a request is not a result.
         */
        state.routing.push({
          turnId: e.turnId,
          stepIndex: e.index,
          engineResolved: e.model,
          requested: switching ? decision.model : null,
          actual: null,
          tier: decision.tier,
          action: decision.action,
          reason: decision.reason,
          expectation: decision.expectation,
          outcome: switching ? 'pending' : 'kept',
          at: Date.now(),
        })

        // The engine's own choice is an observation worth keeping, so
        // `/nexus models` can show what this environment actually resolves.
        noteModelSeen(e.model, Date.now())

        if (switching && decision.model !== null) {
          state.router.lastSwitch = { turnId: e.turnId, stepIndex: e.index }
          if (decision.tier !== 'unknown') state.router.lastTier = decision.tier
          // Hold this model for the rest of the turn.
          state.router.turnModel = { turnId: e.turnId, model: decision.model }
          event = { ...e, model: decision.model }
          noteModelRequested(decision.model, Date.now())
          if (state.settings.router.explain) {
            await $.ui.log(`router: ${e.model} → ${decision.model} — ${decision.reason}`)
          }
        } else if (state.settings.router.explain && decision.action === 'keep' && e.index === 0) {
          await $.ui.log(`router: keeping ${e.model} — ${decision.reason}`)
        }
      } catch (error) {
        // Routing must never break a request: fall through on the original.
        noteFailure('turn.step/route', error)
        event = e
      }
    }

    /*
     * Record the request in the graph BEFORE the model is called, using the
     * model the request will actually use. Tool calls made during this step
     * correlate against it, so it has to exist first.
     */
    let requestNodeId: string | null = null
    if (isEnabled(state.settings, 'workspace')) {
      try {
        const node = state.collector.onRequest({
          turnId: e.turnId,
          index: e.index,
          model: event.model,
          at: Date.now(),
          ...(e.agentId === undefined ? {} : { agentId: e.agentId }),
        })
        requestNodeId = node.id
        state.openRequests.set(`${e.turnId}:${e.index}`, node.id)

        const latest = state.routing.last()
        if (latest !== undefined && latest.turnId === e.turnId && latest.stepIndex === e.index) {
          state.collector.onRoutingDecision({
            requestNodeId: node.id,
            action: latest.action,
            fromModel: latest.engineResolved,
            toModel: latest.requested ?? latest.engineResolved,
            tier: String(latest.tier),
            reason: latest.reason,
            turnId: e.turnId,
            at: Date.now(),
          })
        }
      } catch (error) {
        noteFailure('turn.step/collector', error)
      }
    }

    const result = yield* next(event)

    /*
     * Reconcile the decision against what actually happened.
     *
     * This is the part that was missing. NEXUS asked for Haiku on a real
     * session; the engine rejected the alias, failed the step, and answered on
     * a fallback — and the record still said the switch succeeded. Comparing
     * `result.usage.model` against what was requested is the only way to know,
     * and it is also what stops NEXUS asking again for a model that does not
     * work here.
     */
    try {
      const record = state.routing.last()
      if (record !== undefined && record.turnId === e.turnId && record.stepIndex === e.index) {
        const answered = result.usage === null ? null : result.usage.model
        record.actual = answered

        if (record.requested === null) {
          record.outcome = 'kept'
          if (answered !== null) noteModelAnswered(answered, Date.now())
        } else if (answered === null) {
          /*
           * No usage means nothing ran on it: a hard rejection. This is the
           * alias case, where the engine reports `unrecognized_model`, fails
           * the step and retries elsewhere. Acted on at once.
           */
          record.outcome = 'no-usage'
          noteModelRejected(
            record.requested,
            'the step NEXUS redirected reported no usage, so nothing ran on it',
            Date.now(),
          )
          if (state.settings.router.explain) {
            await $.ui.log(
              `router: ${record.requested} did not run (no usage reported); NEXUS will stop asking for it this session`,
            )
          }
        } else if (answered === record.requested) {
          record.outcome = 'applied'
          noteModelAnswered(answered, Date.now())
        } else if (isSafetyFallback(record.requested, answered)) {
          /*
           * A documented safety-classifier fallback. The requested model is
           * healthy — a classifier judged the request's *content* and re-ran
           * it elsewhere — so this must not count against availability, or
           * NEXUS would abandon a working model because one prompt mentioned
           * something the classifier cares about.
           */
          record.outcome = 'safety-fallback'
          noteModelAnswered(answered, Date.now())
          noteSafetyFallback(record.requested, answered, Date.now())
          if (state.settings.router.explain) {
            await $.ui.log(
              `router: a safety classifier re-ran this request on ${answered} instead of ${record.requested}. That is the documented fallback for ${record.requested}, so it stays in use — but no saving was made on this request.`,
            )
          }
        } else {
          /*
           * Something else answered and the pair is not a documented safety
           * fallback. Could be an unrecognised model, a configured
           * `--fallback-model`, or a transient overload — indistinguishable
           * from here, so one occurrence is tolerated before setting it aside.
           */
          record.outcome = 'diverged'
          noteModelAnswered(answered, Date.now())
          const verdict = noteModelDiverged(record.requested, answered, Date.now())
          if (state.settings.router.explain) {
            const tail = verdict.setAside
              ? ` NEXUS will stop asking for ${record.requested} this session.`
              : ' Keeping it in use for now, in case that was transient.'
            await $.ui.log(
              `router: asked for ${record.requested} but ${answered} answered — no saving was made.${tail}`,
            )
          }
        }
      }
    } catch (error) {
      noteFailure('turn.step/reconcile', error)
    }

    if (requestNodeId !== null && isEnabled(state.settings, 'workspace')) {
      try {
        state.collector.onRequestResult({
          requestNodeId,
          turnId: e.turnId,
          stopReason: result.stopReason,
          usage: result.usage,
          at: Date.now(),
        })
      } catch (error) {
        noteFailure('turn.step/collector-result', error)
      }
      state.openRequests.delete(`${e.turnId}:${e.index}`)
    }

    if (isEnabled(state.settings, 'economist')) {
      try {
        if (result.usage !== null) {
          state.usage.push({
            turnId: result.turnId,
            stepIndex: result.index,
            model: result.usage.model,
            input_tokens: result.usage.input_tokens,
            output_tokens: result.usage.output_tokens,
            cache_read_input_tokens: result.usage.cache_read_input_tokens,
            cache_creation_input_tokens: result.usage.cache_creation_input_tokens,
            at: Date.now(),
          })
        }
      } catch (error) {
        noteFailure('turn.step/usage', error)
      }
    }

    return result
  })

  /*
   * End of a turn: record the answer, and release the turn correlation.
   *
   * A subagent's run fires this with `e.agentId` set, so the main
   * conversation's turn id is only cleared for a main-thread turn.
   */
  on('turn.complete', async ($, e, next) => {
    /*
     * Flushed at the end of the turn, after the collector below has recorded
     * it — so the segment carries the turn's own answer node rather than
     * leaving it for the next one.
     */
    const flushJournal = async (): Promise<void> => {
      const plan = planTurnSegment(e.turnId, false)
      if (plan === null) return
      try {
        await $.fs.write(plan.path, plan.text)
        commitJournalWrite(plan)
      } catch (error) {
        noteFailure('turn.complete/journal', error)
        state.journal.lastError = error instanceof Error ? error.message : String(error)
      }
    }

    if (isEnabled(state.settings, 'workspace')) {
      try {
        state.collector.onTurnComplete({
          turnId: e.turnId,
          answer: e.answer,
          durationMs: e.durationMs,
          isAborted: e.isAborted,
          at: Date.now(),
        })
      } catch (error) {
        noteFailure('turn.complete/collector', error)
      }
    }

    // Keep the main loop's last turn for the critic. A subagent's turn is
    // skipped: its answer does not answer the user's prompt.
    if (e.agentId === undefined) {
      state.lastTurn = {
        turnId: e.turnId,
        prompt: state.lastPromptText,
        answer: e.answer,
        at: Date.now(),
      }
    }

    /*
     * The research verifier, when enabled.
     *
     * Classifies the answer's factual claims against what the session read,
     * and writes `claim` nodes with `supports` / `contradicts` edges into the
     * graph — every edge pointing at a source node a real tool call created,
     * so no citation can be invented.
     */
    if (e.agentId === undefined && isEnabled(state.settings, 'verifier') && e.answer.trim() !== '') {
      try {
        const report = verify({ answer: e.answer, graph: state.graph })
        state.lastProvenance = report
        if (isEnabled(state.settings, 'workspace')) {
          recordProvenance(state.graph, report, { at: Date.now(), turnId: e.turnId })
        }
        const doubtful = report.counts.contradicted + report.counts.unsupported
        if (doubtful > 0) {
          await $.ui.log(`${summariseProvenance(report)} — /nexus sources for the evidence`)
        }
      } catch (error) {
        noteFailure('turn.complete/verifier', error)
      }
    }

    /*
     * The critic, when enabled.
     *
     * Entirely deterministic: it compares the answer against the graph's
     * observed record and calls no model. `turn.complete` can return `{ text }`
     * to show a line under the answer, which is where a finding belongs — the
     * user sees it next to the claim it concerns.
     */
    if (e.agentId === undefined && isEnabled(state.settings, 'critic') && e.answer.trim() !== '') {
      try {
        const report = critique({
          answer: e.answer,
          prompt: state.lastPromptText,
          graph: state.graph,
          turnId: e.turnId,
        })
        state.lastCritique = report

        const warnings = report.findings.filter((f) => f.severity === 'warn')
        if (warnings.length > 0) {
          const lines = warnings.map((f) => `  ! ${f.message}`).join('\n')
          await $.ui.log(`${summariseReport(report)} — /nexus critic for the evidence`)
          // This hook returns early here, so the flush happens on this path too.
          await flushJournal()
          return {
            text: `NEXUS critic: ${warnings.length} claim(s) the session record does not support.\n${lines}`,
          }
        }
      } catch (error) {
        noteFailure('turn.complete/critic', error)
      }
    }

    if (e.agentId === undefined && state.currentTurnId === e.turnId) {
      state.currentTurnId = null
    }
    if (state.router.turnModel !== null && state.router.turnModel.turnId === e.turnId) {
      state.router.turnModel = null
    }

    await flushJournal()
    return next(e)
  })

  // -------------------------------------------------------- event collector
  /*
   * The Neural Workspace's tool collector, on EVERY tool call.
   *
   * Deliberately a separate hook from Guardian's, with no matcher. Guardian
   * only inspects the four tools that can destroy something, and folding the
   * collector into that hook meant the graph never saw `Read`, `Grep`,
   * `WebFetch` or any MCP tool — so `reads-from` relationships essentially
   * never appeared and the graph was a partial record claiming to be a full
   * one.
   *
   * Registered BEFORE Guardian's hook, which makes it outermost: it sees the
   * call first and the result last, so it records Guardian's refusal as the
   * call's outcome. Two hooks on one event with different matchers is allowed;
   * what the engine refuses is the same event registered twice under the same
   * matcher.
   *
   * This hook never gates: it always returns what `next` gave it.
   */
  on('tool.call', async (_$, e, next) => {
    if (!isEnabled(state.settings, 'workspace')) return next(e)

    let toolNodeId: string | null = null
    const key = typeof e.tool_use_id === 'string' ? e.tool_use_id : null

    try {
      const node = state.collector.onToolCall({
        tool: e.tool,
        args: e as Readonly<Record<string, unknown>>,
        // Correlated, not stated: tool.call carries no turnId of its own.
        ...(state.currentTurnId === null ? {} : { turnId: state.currentTurnId }),
        at: Date.now(),
      })
      toolNodeId = node.id
      // Let Guardian's hook, which runs inside this one, find the node to
      // attach its findings to.
      if (key !== null) state.toolNodes.set(key, node.id)
    } catch (error) {
      noteFailure('tool.call/collector', error)
    }

    const result = await next(e)

    if (toolNodeId !== null) {
      try {
        state.collector.onToolResult({
          toolNodeId,
          tool: e.tool,
          isError: result.isError === true,
          denied: typeof result.deny === 'string',
          message: typeof result.deny === 'string' ? result.deny : '',
          ...(state.currentTurnId === null ? {} : { turnId: state.currentTurnId }),
          at: Date.now(),
        })

        // Attach whatever Guardian found for this same call.
        const findings = key === null ? [] : (state.pendingFindings.get(key) ?? [])
        for (const f of findings) {
          state.collector.onGuardianFinding({
            toolNodeId,
            rule: f.rule,
            severity: f.severity,
            message: f.message,
            outcome: typeof result.deny === 'string' ? 'denied' : 'asked',
            ...(state.currentTurnId === null ? {} : { turnId: state.currentTurnId }),
            at: Date.now(),
          })
        }
      } catch (error) {
        noteFailure('tool.call/collector-result', error)
      }
    }

    if (key !== null) {
      state.pendingFindings.delete(key)
      state.toolNodes.delete(key)
    }

    return result
  })

  // --------------------------------------------------------------- guardian
  /*
   * Guardian uses the two tool events for two different jobs.
   *
   *   `tool.call`  refuses a CRITICAL finding outright. The call never runs
   *                and Claude reads the reason as the tool's result.
   *
   *   `tool.check` turns a WARNING into Claude Code's own permission prompt by
   *                tightening the decision to `ask`.
   *
   * Warnings deliberately go through `tool.check` rather than a mod-drawn
   * question. A mod cannot restyle or fake the permission prompt, so routing
   * warnings into it means the user is answering Claude Code, not NEXUS. It
   * also keeps Guardian inside the permission system instead of beside it.
   *
   * Both hooks are gating, so both have a `.catch` that fails closed. Without
   * one, a hook that throws is skipped by the engine and the call it was
   * guarding proceeds — the opposite of what a guard is for.
   */
  on('tool.call', { tool: ['Bash', 'Write', 'Edit', 'NotebookEdit'] }, async ($, e, next) => {
    if (!isEnabled(state.settings, 'guardian')) return next(e)

    let findings
    try {
      findings = inspectToolCall(
        { tool: e.tool, args: e as Readonly<Record<string, unknown>> },
        {
          projectRoot: state.projectRoot,
          scanForSecrets: state.settings.guardian.redactSecrets,
        },
      )
    } catch (error) {
      noteFailure('tool.call/guardian', error)
      return next(e)
    }

    if (findings.length === 0) return next(e)

    // Publish the findings so the collector hook wrapping this one can attach
    // them to the same call's node, keyed by the id the engine minted.
    if (typeof e.tool_use_id === 'string') {
      state.pendingFindings.set(e.tool_use_id, findings)
    }

    state.findings.push({
      tool: e.tool,
      findings,
      at: Date.now(),
      outcome: 'passed',
    })

    const critical = findings.filter((f) => f.severity === 'critical')
    if (critical.length > 0 && state.settings.guardian.destructiveCommands !== 'warn') {
      const record = state.findings.last()
      if (record !== undefined) record.outcome = 'denied'
      const reasons = critical.map((f) => f.message).join(' ')
      return {
        deny: `NEXUS Guardian refused this call: ${reasons} If this is genuinely intended, the user can run it themselves, or disable Guardian with /nexus off guardian.`,
      }
    }

    for (const f of findings) {
      await $.ui.log(`guardian [${f.severity}] ${f.rule}: ${f.message}`)
    }

    return next(e)
  }).catch(async (_$, e, next) => {
    // Fail closed: if the guard itself broke, do not let the call through.
    noteFailure('tool.call/guardian.catch', next.error.message)
    return {
      deny: `NEXUS Guardian could not evaluate this ${String(e.tool)} call (${next.error.kind}), so it was not run. Re-run it, or disable Guardian with /nexus off guardian.`,
    }
  })

  on('tool.check', { tool: ['Bash', 'Write', 'Edit', 'NotebookEdit'] }, async ($, e, next) => {
    // Always take the engine's decision first: rules, permission mode, managed
    // settings and PreToolUse hooks have all had their say by this point.
    const decided = await next(e)
    if (!isEnabled(state.settings, 'guardian')) return decided

    try {
      // `e.input` is `unknown` in the engine's own declarations: a tool's
      // arguments are not statically known at this point. Narrow it rather
      // than asserting a shape, so a tool whose input is not an object
      // produces no findings instead of a thrown hook.
      const args: Readonly<Record<string, unknown>> =
        typeof e.input === 'object' && e.input !== null && !Array.isArray(e.input)
          ? (e.input as Readonly<Record<string, unknown>>)
          : {}

      const findings = inspectToolCall(
        { tool: e.tool, args },
        {
          projectRoot: state.projectRoot,
          scanForSecrets: state.settings.guardian.redactSecrets,
        },
      )
      if (findings.length === 0) return decided

      // Honours both guardian settings; see `wantedDecision`.
      const wanted = wantedDecision(findings, state.settings.guardian)
      const final = tighten(decided.decision, wanted)

      if (final !== decided.decision) {
        await $.ui.log(`guardian: ${decided.decision} → ${final} (${summariseFindings(findings)})`)
        /*
         * Record the escalation against this call.
         *
         * `tool.call`'s guardian hook wraps this one and has already pushed
         * the record for the same call, so `last()` is this call's — guarded
         * by the tool name and by `passed`, so a record already settled as
         * `denied` is never overwritten and a mismatched one is left alone.
         */
        const record = state.findings.last()
        if (record !== undefined && record.tool === e.tool && record.outcome === 'passed') {
          record.outcome = final === 'deny' ? 'denied' : 'asked'
        }
      }
      // `tighten` can only move toward deny, so this can never approve a call
      // the engine would have questioned or refused.
      return { decision: final, reason: findings.map((f) => f.message).join(' ') }
    } catch (error) {
      noteFailure('tool.check/guardian', error)
      return decided
    }
  }).catch(async (_$, e, next) => {
    noteFailure('tool.check/guardian.catch', next.error.message)
    // Fail closed, but only as far as `ask`: denying outright here would block
    // work on a guard bug, and the user is present to decide.
    return { decision: 'ask', reason: `NEXUS Guardian failed to evaluate this ${String(e.tool)} call (${next.error.kind}).` }
  })

  // -------------------------------------------------------------- dashboard
  /*
   * Mission Control.
   *
   * `ui.render` on the `Pane` site, drawn from the same state the rest of
   * NEXUS writes, so what it shows is the session's real activity. The content
   * is built by the pure `renderDashboard` view model; this hook only maps its
   * rows onto the engine's elements.
   *
   * The hook returns `next(e)` for any pane that is not NEXUS's, so other
   * mods' panes draw normally.
   */
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const redraw = (): void => {
      $.ui.invalidate('ui.render')
    }

    const columns = typeof e.props.bodyColumns === 'number' ? e.props.bodyColumns : 80

    let view
    try {
      view = renderDashboard({
        active: activeTab,
        settings: state.settings,
        sessionModel: state.sessionModel,
        projectRoot: state.projectRoot,
        surface: e.surface,
        started: state.started,
        graph: state.graph,
        graphStats: state.graph.stats(),
        routing: state.routing.all(),
        usage: state.usage.all(),
        totals: totalUsage(state.usage.all()),
        prompts: state.prompts.all(),
        findings: state.findings.all(),
        failures: state.failures.all(),
        rateLimitPressure: state.router.rateLimitPressure,
        contextPressure: state.router.contextPressure,
        columns,
        now: Date.now(),
        provenance:
          state.lastProvenance === null
            ? null
            : { counts: state.lastProvenance.counts, claims: state.lastProvenance.claims.length },
      })
    } catch (error) {
      // A broken panel must not take the pane down with it.
      noteFailure('ui.render/dashboard', error)
      return Text({ children: ['NEXUS: the dashboard failed to render. /nexus status still works.'] })
    }

    // The tab strip: one plain button per section, the active one undimmed.
    const tabRow = Box({
      flexDirection: 'row',
      columnGap: 2,
      children: view.tabs.map((tab) =>
        Button({
          key: `tab-${tab.key}`,
          label: `${tab.hotkey}:${tab.label}`,
          hotkey: tab.hotkey,
          plain: true,
          dimColor: tab.key !== view.active,
          onPress: () => {
            activeTab = tab.key
            redraw()
          },
        }),
      ),
    })

    /** One view-model row as an element. */
    const toElement = (row: Row, index: number): ReturnType<typeof Text> => {
      switch (row.kind) {
        case 'blank':
          return Text({ children: [' '] })
        case 'heading':
          return Text({ bold: true, color: 'cyan', children: [row.text] })
        case 'kv':
          return Box({
            key: `r${index}`,
            flexDirection: 'row',
            columnGap: 1,
            children: [
              Text({ dimColor: true, children: [row.label.padEnd(20)] }),
              Text({ ...(row.color === undefined ? {} : { color: row.color }), children: [row.value] }),
            ],
          })
        case 'text':
          return Text({
            ...(row.color === undefined ? {} : { color: row.color }),
            ...(row.dim === true ? { dimColor: true } : {}),
            ...(row.bold === true ? { bold: true } : {}),
            wrap: 'truncate-end',
            children: [row.text],
          })
        case 'note':
          return Box({
            key: `r${index}`,
            flexDirection: 'row',
            columnGap: 1,
            children: [
              Text({ ...(row.color === undefined ? {} : { color: row.color }), children: [row.symbol] }),
              Text({ wrap: 'truncate-end', children: [row.text] }),
            ],
          })
        case 'bar':
          return Box({
            key: `r${index}`,
            flexDirection: 'row',
            columnGap: 1,
            children: [
              Text({ dimColor: true, children: [row.label.padEnd(18)] }),
              Text({
                ...(row.color === undefined ? {} : { color: row.color }),
                children: [bar(row.fraction, Math.max(8, Math.min(24, columns - 42)))],
              }),
              Text({ dimColor: true, children: [row.value] }),
            ],
          })
      }
    }

    return Box({
      flexDirection: 'column',
      children: [
        tabRow,
        Text({ children: [' '] }),
        ...view.rows.map(toElement),
        Text({ children: [' '] }),
        Text({ dimColor: true, wrap: 'truncate-end', children: [view.footer] }),
      ],
    })
  })

  // --------------------------------------------------------------- commands
  on('command.run', { command: 'nexus' }, async ($, e) => {
    const { verb, rest } = parseArgs(e.args)

    try {
      switch (verb) {
        case 'status':
          return { text: renderStatus() }

        case 'help':
          return { text: HELP }

        case 'dashboard':
        case 'open': {
          if (!isEnabled(state.settings, 'dashboard')) {
            return { text: 'NEXUS: the dashboard module is off. Turn it on with /nexus on dashboard' }
          }
          const wanted = TABS.find((t) => t.key === rest)
          if (wanted !== undefined) activeTab = wanted.key
          const opened = await $.ui.open({ id: PANE_ID, title: 'NEXUS', focus: true, closeOnEscape: true })
          const placed = normalisePaneOpen(opened)
          if (!placed.isPlaced) {
            // A pane can decline to appear in a narrow terminal; say so rather
            // than leaving the user wondering.
            return {
              text: `NEXUS: the dashboard could not be placed${placed.reason === undefined ? '' : ` (${placed.reason})`}. Widen the terminal and run /nexus dashboard again.`,
            }
          }
          // Say that it opened. A pane that paints outside the transcript is
          // invisible to anything reading the transcript — including a
          // `claude -p` run, where the pane mounts but is never drawn.
          return {
            text: `NEXUS: dashboard open on the ${activeTab} tab. It redraws as the session produces events. Tabs: ${TABS.map((t) => t.key).join(', ')}.`,
          }
        }

        case 'close':
          await $.ui.close({ id: PANE_ID })
          return {}

        case 'context':
        case 'navigator': {
          if (!isEnabled(state.settings, 'navigator')) {
            return { text: 'NEXUS: the navigator module is off. Turn it on with /nexus on navigator' }
          }
          let saved: unknown = []
          try {
            saved = await $.store.get(CHECKPOINTS_KEY)
          } catch (error) {
            noteFailure('command.run/context-store', error)
          }
          return {
            text: renderContext({
              health: contextHealth(state.router.contextPressure),
              digest: digest(state.graph),
              files: fileIndex(state.graph),
              checkpoints: parseCheckpoints(saved),
            }),
          }
        }

        case 'checkpoint': {
          if (!isEnabled(state.settings, 'navigator')) {
            return { text: 'NEXUS: the navigator module is off. Turn it on with /nexus on navigator' }
          }
          const point = checkpoint(state.graph, {
            label: rest,
            root: state.projectRoot,
            model: state.sessionModel,
            at: Date.now(),
          })
          // Read the stored list again right before writing it: another
          // session shares this store, and a get-then-set is not atomic.
          let existing: unknown = []
          try {
            existing = await $.store.get(CHECKPOINTS_KEY)
          } catch (error) {
            noteFailure('command.run/checkpoint-read', error)
          }
          const history = addCheckpoint(parseCheckpoints(existing), point)
          await $.store.set(CHECKPOINTS_KEY, history)
          return {
            text: `NEXUS: checkpoint saved as "${point.label}" (${point.digest.counts.changes} change(s), ${point.files.length} file(s)). /nexus recall reads it back.`,
          }
        }

        case 'recall': {
          let saved: unknown = []
          try {
            saved = await $.store.get(CHECKPOINTS_KEY)
          } catch (error) {
            noteFailure('command.run/recall', error)
          }
          const history = parseCheckpoints(saved)
          const wanted =
            rest === ''
              ? (history[history.length - 1] ?? null)
              : (history.filter((p) => p.label.toLowerCase().includes(rest.toLowerCase())).pop() ?? null)
          return { text: renderRecall(wanted) }
        }

        case 'history':
        case 'timemachine': {
          if (!isEnabled(state.settings, 'timeMachine')) {
            return {
              text: [
                'NEXUS: the Time Machine module is off.',
                '',
                '  It is the only module that runs a subprocess, and only read-only',
                '  git queries, so it stays off until you turn it on:',
                '',
                '    /nexus on timeMachine',
                '',
                '  /nexus perms lists exactly which git commands it can build.',
              ].join(NEWLINE),
            }
          }

          const view: HistoryView = {
            git: null,
            gitUnavailable: null,
            milestones: isEnabled(state.settings, 'workspace') ? milestones(state.graph) : [],
          }

          /*
           * Read-only git.
           *
           * Every argv comes from `assertReadOnlyGit`, which takes a closed
           * union and cannot produce a mutating command. `isReadOnlyGit` is
           * asserted again at the call site, so the property is checked where
           * the subprocess actually starts and not only where it is built.
           */
          try {
            const branchArgv = assertReadOnlyGit({ kind: 'branch' })
            if (!isReadOnlyGit(branchArgv)) throw new Error('refused: not a read-only git command')
            const branch = await $.process.run(branchArgv, { cwd: state.projectRoot, timeoutMs: 15_000 })

            if (branch.exitCode !== 0) {
              view.gitUnavailable = 'this directory is not a git repository'
            } else {
              const statusArgv = assertReadOnlyGit({ kind: 'status' })
              const logArgv = assertReadOnlyGit({ kind: 'log', limit: 8 })
              const statArgv = assertReadOnlyGit({ kind: 'diffstat' })
              for (const argv of [statusArgv, logArgv, statArgv]) {
                if (!isReadOnlyGit(argv)) throw new Error('refused: not a read-only git command')
              }

              const status = await $.process.run(statusArgv, { cwd: state.projectRoot, timeoutMs: 15_000 })
              const log = await $.process.run(logArgv, { cwd: state.projectRoot, timeoutMs: 15_000 })
              const stat = await $.process.run(statArgv, { cwd: state.projectRoot, timeoutMs: 15_000 })

              view.git = {
                branch: branch.stdout.trim(),
                commits: parseLog(log.stdout),
                working: parseStatus(status.stdout),
                delta: totalDelta(parseNumstat(stat.stdout)),
              }
            }
          } catch (error) {
            // $.process.run rejects when git cannot start or times out.
            noteFailure('command.run/history-git', error)
            view.gitUnavailable = `git could not be read (${error instanceof Error ? error.message : String(error)})`
          }

          return { text: renderHistory(view) }
        }

        case 'diff': {
          if (!isEnabled(state.settings, 'timeMachine')) {
            return { text: 'NEXUS: the Time Machine module is off. Turn it on with /nexus on timeMachine' }
          }
          if (rest === '') {
            return { text: 'NEXUS: /nexus diff <path> needs a file path.' }
          }

          try {
            const argv = assertReadOnlyGit({ kind: 'file-diff', path: rest })
            if (!isReadOnlyGit(argv)) throw new Error('refused: not a read-only git command')
            const diff = await $.process.run(argv, { cwd: state.projectRoot, timeoutMs: 30_000 })
            if (diff.exitCode !== 0) {
              return { text: `NEXUS: git could not diff ${rest} (${diff.stderr.trim() || 'unknown error'})` }
            }

            const statArgv = assertReadOnlyGit({ kind: 'diffstat' })
            const stat = await $.process.run(statArgv, { cwd: state.projectRoot, timeoutMs: 15_000 })
            const delta = parseNumstat(stat.stdout).find((d) => rest.endsWith(d.path) || d.path.endsWith(rest))

            return { text: renderDiff(rest, diff.stdout, delta ?? null) }
          } catch (error) {
            noteFailure('command.run/diff', error)
            return { text: `NEXUS: ${error instanceof Error ? error.message : String(error)}` }
          }
        }

        case 'sources':
        case 'provenance': {
          if (!isEnabled(state.settings, 'verifier')) {
            return {
              text: 'NEXUS: the verifier module is off. Turn it on with /nexus on verifier',
            }
          }
          if (state.lastTurn === null) {
            return { text: 'NEXUS: no completed turn to check yet.' }
          }
          const report = verify({ answer: state.lastTurn.answer, graph: state.graph })
          state.lastProvenance = report
          return { text: renderProvenance(report) }
        }

        case 'critic': {
          if (state.lastTurn === null) {
            return { text: 'NEXUS: no completed turn to check yet.' }
          }
          const report = critique({
            answer: state.lastTurn.answer,
            prompt: state.lastTurn.prompt,
            graph: state.graph,
            turnId: state.lastTurn.turnId,
          })
          state.lastCritique = report
          return { text: renderReport(report) }
        }

        case 'plan': {
          if (rest !== 'api' && rest !== 'subscription' && rest !== 'unknown') {
            return {
              text: [
                'NEXUS: plan must be api, subscription or unknown.',
                '',
                '  api           billed per token against an API key; a cost estimate is meaningful',
                '  subscription  Pro/Max/Team; marginal token cost is zero, so only a list-price',
                '                equivalent is shown and the rate limit is what matters',
                '  unknown       the default; NEXUS will not guess',
              ].join('\n'),
            }
          }
          state.settings.economist.plan = rest
          await $.store.set(SETTINGS_KEY, state.settings)
          return { text: `NEXUS: billing plan recorded as ${rest}.` }
        }

        case 'cost': {
          const cost = estimate(
            totalUsage(state.usage.all()),
            state.settings.economist.pricesPerMTok,
            state.settings.economist.plan,
          )
          const lines: string[] = ['NEXUS token economics', '']
          lines.push("  measured tokens (from each request's reported usage)")
          const t = totalUsage(state.usage.all())
          lines.push(`    requests      ${t.requests}`)
          lines.push(`    input         ${t.input}`)
          lines.push(`    output        ${t.output}`)
          lines.push(`    cache read    ${t.cacheRead}`)
          lines.push(`    cache write   ${t.cacheWrite}`)
          lines.push('')
          lines.push(`  cost basis      ${cost.basis}`)
          if (cost.totalUsd !== null) lines.push(`  figure          ${formatUsd(cost.totalUsd)}`)
          for (const model of cost.models) {
            lines.push(`    ${model.model}: ${formatUsd(model.usd)} (${model.requests} req)`)
          }
          lines.push('')
          for (const caveat of cost.caveats) lines.push(`  ~ ${caveat}`)
          return { text: lines.join('\n') }
        }

        case 'models':
          return { text: renderModels() }

        case 'graph':
        case 'workspace':
          return { text: renderGraph() }

        case 'perms':
        case 'permissions':
          return { text: renderPermissions() }

        case 'on':
        case 'off': {
          if (!isModuleId(rest)) {
            return { text: `Unknown module "${rest}". Modules: ${MODULE_IDS.join(', ')}` }
          }
          state.settings.enabled[rest] = verb === 'on'
          await $.store.set(SETTINGS_KEY, state.settings)
          return { text: `NEXUS: ${rest} is now ${verb}.` }
        }

        case 'mode': {
          if (rest !== 'fast' && rest !== 'balanced' && rest !== 'quality' && rest !== 'manual') {
            return { text: `Routing mode must be fast, balanced, quality or manual (got "${rest}").` }
          }
          state.settings.router.mode = rest
          await $.store.set(SETTINGS_KEY, state.settings)
          return { text: `NEXUS: routing mode is now ${rest}.` }
        }

        case 'prompt': {
          if (rest !== 'auto' && rest !== 'review' && rest !== 'confirm' && rest !== 'off') {
            return { text: `Prompt mode must be auto, review, confirm or off (got "${rest}").` }
          }
          state.settings.promptArchitect.mode = rest
          await $.store.set(SETTINGS_KEY, state.settings)
          return { text: `NEXUS: prompt mode is now ${rest}.` }
        }

        case 'model': {
          if (rest === 'auto' || rest === '') {
            state.router.forcedTier = null
            return { text: 'NEXUS: tier pin cleared; routing is automatic again.' }
          }
          const tier = asTier(rest)
          if (tier === null) {
            return { text: `Tier must be light, balanced, advanced or auto (got "${rest}").` }
          }
          state.router.forcedTier = tier
          return { text: `NEXUS: pinned to the ${tier} tier until you run /nexus model auto.` }
        }

        case 'content': {
          /*
           * What may be written down, as opposed to merely counted.
           *
           * `workspace.storeContent` governs both the in-memory graph and the
           * journal: with it off, content-bearing nodes (prompt, output,
           * claim, evidence, document) get a metadata-only label, no node
           * carries a `data` payload, and a prompt correction is reduced to
           * the rule that fired. Everything that is *about* the session
           * rather than *of* it — model decisions, tool calls, file paths,
           * relationships and their provenance, token usage — is unaffected.
           */
          if (rest !== 'on' && rest !== 'off' && rest !== '') {
            return { text: 'NEXUS: /nexus content [on|off]' }
          }

          if (rest === '') {
            return {
              text: [
                `NEXUS content: ${state.settings.workspace.storeContent ? 'ON' : 'OFF (metadata only)'}`,
                '',
                state.settings.workspace.storeContent
                  ? '  Prompt text, answer text and document contents are recorded.'
                  : '  Prompt text, answer text and document contents are NOT recorded.',
                '  Either way these are kept: model requested/resolved/actual,',
                '  tool calls and their outcomes, file paths, node relationships',
                '  with their provenance, and token usage.',
                '',
                '  /nexus content off   keep metadata only',
                '  /nexus content on    include prompt and answer text',
              ].join(NEWLINE),
            }
          }

          const wanted = rest === 'on'
          if (state.settings.workspace.storeContent === wanted) {
            return { text: `NEXUS: content recording is already ${rest}.` }
          }
          state.settings.workspace.storeContent = wanted
          try {
            await $.store.set(SETTINGS_KEY, state.settings)
          } catch (error) {
            noteFailure('command/content.save', error)
            return { text: 'NEXUS: the setting could not be saved, so it would not survive this session.' }
          }

          /*
           * Apply it to the live graph immediately, so the rest of this
           * session honours the new setting rather than waiting for a restart.
           * Nodes already recorded keep the labels they were given: this
           * changes what is captured from now on, and says so.
           */
          try {
            state.graph.configure({
              maxNodes: state.settings.workspace.maxNodes,
              storeContent: wanted,
              redactSecrets: state.settings.guardian.redactSecrets,
            })
          } catch (error) {
            noteFailure('command/content.configure', error)
          }

          return {
            text: [
              `NEXUS: content recording is now ${rest}.`,
              wanted
                ? '  Prompt and answer text will be recorded from now on.'
                : '  Only metadata is recorded from now on: no prompt text, no answer',
              wanted ? '' : '  text, no document contents.',
              '  Model decisions, tool calls, file paths, relationships and token',
              '  usage are kept either way.',
              state.graph.size === 0
                ? ''
                : `  ${state.graph.size} node(s) already recorded in this session keep the labels they were given.`,
            ]
              .filter((l) => l !== '')
              .join(NEWLINE),
          }
        }

        case 'journal': {
          const j = state.settings.journal

          if (rest === 'on' || rest === 'off') {
            const wanted = rest === 'on'
            if (j.enabled === wanted) {
              return { text: `NEXUS: the journal is already ${rest}.` }
            }
            j.enabled = wanted
            try {
              await $.store.set(SETTINGS_KEY, state.settings)
            } catch (error) {
              noteFailure('command/journal.save', error)
              return { text: 'NEXUS: the setting could not be saved, so it would not survive this session.' }
            }
            if (!wanted) {
              // Writing stops at once. Nothing already written is touched:
              // `erase` is the explicit way to do that.
              state.journal.active = false
              return {
                text: [
                  'NEXUS: the journal is now off. Nothing further will be written.',
                  state.journal.segments === 0
                    ? ''
                    : `  ${state.journal.segments} segment(s) already written are left in ${state.journal.directory}`,
                  state.journal.segments === 0 ? '' : '  /nexus journal erase  removes their contents',
                ]
                  .filter((l) => l !== '')
                  .join(NEWLINE),
              }
            }
            const base = journalBase(j.directory, state.projectRoot)
            return {
              text: [
                'NEXUS: the journal is now on. It starts with your next session.',
                `  directory   ${base}`,
                '',
                '  It records prompts, routing decisions, tool calls, token usage',
                '  and the knowledge graph — one file per turn, written once.',
                state.settings.workspace.storeContent
                  ? '  Prompt and result text IS included. /nexus content off keeps metadata only.'
                  : '  Metadata only: prompt and result text are not written.',
                state.settings.guardian.redactSecrets
                  ? '  Secret-shaped values are redacted before anything is written.'
                  : '  ! Redaction is OFF. Turn it on with /nexus redact on before enabling this.',
                '',
                '  Add it to .gitignore if it sits inside a repository.',
              ].join(NEWLINE),
            }
          }

          if (rest.startsWith('dir')) {
            const wanted = rest.slice(3).trim()
            if (wanted === '') {
              const verdict = checkJournalDirectory(j.directory, state.projectRoot)
              return {
                text: [
                  `NEXUS journal directory: ${journalBase(j.directory, state.projectRoot)}`,
                  j.directory === '' ? '  (from the project, because no fixed directory is set)' : '  (fixed)',
                  verdict.warning === null ? '' : `  ! ${verdict.warning}`,
                  '',
                  '  /nexus journal dir <absolute path>   write every session there',
                  '  /nexus journal dir project           go back to per-project',
                ]
                  .filter((l) => l !== '')
                  .join(NEWLINE),
              }
            }

            // `project` is the way back to the default, since an empty
            // argument already means "show me".
            const next = wanted === 'project' ? '' : wanted.replace(/^["']|["']$/g, '')
            const verdict = checkJournalDirectory(next, state.projectRoot)
            if (!verdict.ok) return { text: `NEXUS: ${verdict.reason}` }

            j.directory = next
            try {
              await $.store.set(SETTINGS_KEY, state.settings)
            } catch (error) {
              noteFailure('command/journal.dir.save', error)
              return { text: 'NEXUS: the setting could not be saved, so it would not survive this session.' }
            }

            return {
              text: [
                next === ''
                  ? 'NEXUS: the journal goes back to each session\'s own project directory.'
                  : `NEXUS: the journal directory is now ${next}`,
                verdict.warning === null ? '' : `  ! ${verdict.warning}`,
                '  It takes effect from your next session; this one keeps writing',
                '  where it started. Nothing already written is moved or removed.',
              ]
                .filter((l) => l !== '')
                .join(NEWLINE),
            }
          }

          if (rest.startsWith('retention')) {
            const wanted = rest.slice('retention'.length).trim()
            if (wanted === '') {
              return {
                text: [
                  `NEXUS journal retention: ${j.retentionDays} day(s)`,
                  '  A report, not a deletion: NEXUS cannot delete a file, because',
                  '  the mods filesystem API has no remove. /nexus journal lists what',
                  '  is past the window, and /nexus journal erase overwrites segment',
                  '  contents with tombstones.',
                  '',
                  '  /nexus journal retention <days>',
                ].join(NEWLINE),
              }
            }
            const days = Number(wanted)
            if (!Number.isFinite(days) || days < 0 || !Number.isInteger(days)) {
              return { text: `NEXUS: retention must be a whole number of days, got ${JSON.stringify(wanted)}` }
            }
            j.retentionDays = days
            try {
              await $.store.set(SETTINGS_KEY, state.settings)
            } catch (error) {
              noteFailure('command/journal.retention.save', error)
              return { text: 'NEXUS: the setting could not be saved, so it would not survive this session.' }
            }
            return {
              text: `NEXUS: journal retention is now ${days} day(s). Segments older than that are reported as stale; NEXUS cannot delete them.`,
            }
          }

          if (rest === 'where') {
            const base = journalBase(j.directory, state.projectRoot)
            return {
              text: [
                `NEXUS journal directory: ${state.journal.directory === '' ? base : state.journal.directory}`,
                j.enabled ? '' : '  (the journal is off, so nothing is being written there)',
              ]
                .filter((l) => l !== '')
                .join(NEWLINE),
            }
          }

          if (rest === 'erase') {
            if (state.journal.directory === '') {
              return { text: 'NEXUS: this session has written no journal, so there is nothing to erase.' }
            }
            let names: string[] = []
            try {
              const listed = await $.fs.list(state.journal.directory)
              names = listed.filter((entry) => isSegmentFileName(entry.name)).map((entry) => entry.name)
            } catch (error) {
              noteFailure('command/journal.erase.list', error)
              return { text: `NEXUS: ${state.journal.directory} could not be read, so nothing was erased.` }
            }
            if (names.length === 0) {
              return { text: `NEXUS: no segments found in ${state.journal.directory}.` }
            }

            /*
             * Stop journalling for the rest of the session before erasing.
             *
             * Observed in a live run: without this, the end segment written at
             * session end landed *after* the erase, so a user who asked for
             * the record to be gone was left with a new one. "Erase" has to
             * mean the recording stops too.
             */
            state.journal.active = false
            state.journal.stoppedBecause = 'the journal was erased during this session'

            let erased = 0
            const failed: string[] = []
            for (const name of names) {
              const index = Number(name.slice(0, 5))
              const stone = tombstone(state.journal.sessionId, Number.isInteger(index) ? index : 0, Date.now())
              try {
                await $.fs.write(`${state.journal.directory}/${name}`, serialiseSegment(stone))
                erased += 1
              } catch {
                failed.push(name)
              }
            }

            /*
             * Say exactly what happened, including the part NEXUS cannot do.
             * `$.fs` has no remove, so the files remain as tombstones and the
             * directory has to go by hand — claiming the journal was deleted
             * would be false.
             */
            return {
              text: [
                `NEXUS: ${erased} of ${names.length} segment(s) erased. Their contents are gone.`,
                '  Journalling has stopped for the rest of this session.',
                failed.length === 0 ? '' : `  ! could not erase: ${failed.join(', ')}`,
                '',
                '  The files remain as tombstones: the mods filesystem API has no',
                '  remove, so NEXUS cannot delete them. To remove the directory:',
                `    ${state.journal.directory}`,
              ]
                .filter((l) => l !== '')
                .join(NEWLINE),
            }
          }

          if (rest !== '') {
            return { text: 'NEXUS: /nexus journal [on|off|where|dir|retention|erase]' }
          }

          // No argument: the report, with what is actually on disk.
          if (!j.enabled || state.journal.directory === '') {
            return { text: renderJournal(null, null) }
          }
          try {
            const listed = await $.fs.list(state.journal.directory)
            const entries = listed
              .filter((entry) => isSegmentFileName(entry.name))
              .map((entry) => ({ name: entry.name, size: entry.size, mtimeMs: entryMtime(entry) }))
            return { text: renderJournal(entries, null) }
          } catch (error) {
            return { text: renderJournal(null, error instanceof Error ? error.message : String(error)) }
          }
        }

        case 'export': {
          const path = 'nexus-session.json'
          await $.fs.write(path, renderExport())
          return { text: `NEXUS: session records written to ${path}.` }
        }

        case 'clear': {
          let answer = 'Cancel'
          try {
            answer = await $.ui.ask(
              `Erase ${state.routing.size} routing, ${state.usage.size} usage, ${state.prompts.size} prompt and ${state.findings.size} guardian records for this session? This cannot be undone.`,
              ['Erase', 'Cancel'],
            )
          } catch {
            answer = 'Cancel'
          }
          if (answer !== 'Erase') return { text: 'NEXUS: nothing was erased.' }
          clearRecords()
          await $.store.delete('graph')
          return { text: 'NEXUS: local session records erased.' }
        }

        default:
          return { text: `Unknown subcommand "${verb}".\n\n${HELP}` }
      }
    } catch (error) {
      noteFailure(`command.run/${verb}`, error)
      return { text: `NEXUS: /nexus ${verb} failed — ${error instanceof Error ? error.message : String(error)}` }
    }
  })

  /*
   * End-of-session summary.
   *
   * `classic.SessionEnd` rather than the native `session.end`: the native
   * event is absent from the event registry on Claude Code 2.1.270, which
   * `claude plugin validate` rejects outright, while the `classic.` form is
   * accepted there and is documented on current builds. Same capability,
   * wider compatibility. See ENVIRONMENT.md §3a.
   */
  on('classic.SessionEnd', async ($, e, next) => {
    try {
      if (isEnabled(state.settings, 'economist') && state.usage.size > 0) {
        const totals = totalUsage(state.usage.all())
        await $.ui.log(
          `nexus: ${totals.requests} request(s), ${totals.input} in / ${totals.output} out, ${totals.cacheRead} cache read`,
        )
      }
    } catch (error) {
      noteFailure('session.end', error)
    }

    /*
     * Close the journal: a trailing turn, then the end segment.
     *
     * The end segment is what tells a reader the session finished. Its absence
     * is meaningful, so this is the one place the journal tries to write even
     * when the budget is spent.
     */
    if (state.journal.active) {
      try {
        const trailing = planTurnSegment(state.currentTurnId ?? 'unknown', true)
        if (trailing !== null) {
          await $.fs.write(trailing.path, trailing.text)
          commitJournalWrite(trailing)
        }
      } catch (error) {
        noteFailure('session.end/journal.trailing', error)
      }
      try {
        const closing = planEndSegment(String(e.reason ?? 'unknown'))
        if (closing !== null) {
          await $.fs.write(closing.path, closing.text)
          commitJournalWrite(closing)
        }
      } catch (error) {
        noteFailure('session.end/journal.end', error)
      }
    }

    return next(e)
  })
}

export default register

// `modelTier` is re-exported so the status renderer and tests share one
// definition of the tier ladder rather than each having an opinion.
export { modelTier }
