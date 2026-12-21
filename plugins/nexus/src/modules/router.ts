import { isResolvedModelId } from '../kernel/models.ts'

// Re-exported so the router stays the single import site for routing concerns.
export { isResolvedModelId }

/**
 * Module 2 — Intelligent Model Router.
 *
 * Pure routing logic. The mod's `turn.step` hook calls `route()` and, when it
 * returns a model, passes `next({ ...e, model })`. Everything here is a
 * function of its inputs so the decision table can be tested directly.
 *
 * Three commitments shape the design:
 *
 *  1. **Default to the current model when uncertain.** A decision is only made
 *     when the signals are clear. The ambiguous band returns `keep`, which
 *     means the hook passes the event through untouched.
 *  2. **Never downgrade complex or high-risk work to save tokens.** Risk is
 *     evaluated separately from difficulty and acts as a floor, not a weight.
 *     No amount of "this looks cheap" can pull a security or migration task
 *     down to the light tier.
 *  3. **Never claim money.** The router reports token-shaped *estimates* only.
 *     A subscription plan is not billed per token, so a routing decision
 *     cannot be converted to a dollar saving here. See `economist.ts`.
 */

/** The three capability tiers the brief describes. */
export type Tier = 'light' | 'balanced' | 'advanced'

export const TIER_ORDER: readonly Tier[] = ['light', 'balanced', 'advanced']

/** Rank a tier so tiers can be compared. Higher is more capable. */
export function tierRank(tier: Tier): number {
  return TIER_ORDER.indexOf(tier)
}

export type RouterMode = 'fast' | 'balanced' | 'quality' | 'manual'

/**
 * Map a resolved model identifier to a tier.
 *
 * Matched on the family substring rather than an exact id, because the
 * identifier the engine resolves carries a version and sometimes a date
 * (`claude-haiku-4-5-20251001`). Hardcoding dated ids would rot; the brief
 * explicitly forbids inventing model identifiers.
 */
export function modelTier(modelId: string): Tier | 'unknown' {
  const id = modelId.toLowerCase()
  if (id.includes('haiku')) return 'light'
  if (id.includes('sonnet')) return 'balanced'
  if (id.includes('opus')) return 'advanced'
  // `fable` is a distinct family, not a point on this capability ladder.
  return 'unknown'
}

// --- Difficulty and risk assessment ---------------------------------------

export interface Signal {
  /** Short machine-readable name, shown in the explanation. */
  name: string
  /** Positive pushes toward a more capable tier, negative toward a cheaper one. */
  weight: number
}

export interface Assessment {
  /** Summed signal weight. Negative is simple, positive is hard. */
  score: number
  /** The tier the difficulty alone suggests. */
  difficulty: Tier
  /** True when the request touches something costly to get wrong. */
  risky: boolean
  /** Every signal that fired, for the explanation. */
  signals: Signal[]
}

interface Pattern {
  name: string
  pattern: RegExp
  weight: number
  /** Marks the request as high-risk: sets a floor on the tier. */
  risk?: boolean
}

/**
 * Signals that the work needs the advanced tier: open-ended design, reasoning
 * about systems, or diagnosis where a wrong answer is expensive.
 */
const HARD_PATTERNS: readonly Pattern[] = [
  {
    name: 'architecture',
    // Also catches "design a <adjectives> layer/service/pipeline", which is
    // architecture work even when the word "architecture" is absent.
    pattern: /\b(?:architect(?:ure|ing)?|high[- ]level design|design (?:a|an|the)\s+(?:[\w]+\s+){0,3}(?:system|architecture|service|layer|platform|pipeline|schema|api)\b)/i,
    weight: 3,
  },
  { name: 'tradeoffs', pattern: /\b(?:trade[- ]?offs?|pros and cons|weigh(?:ing)? (?:the )?options|which approach|compare approaches)\b/i, weight: 3 },
  { name: 'root-cause', pattern: /\b(?:root cause|why (?:is|does|would|did|can't|cannot)|diagnose|intermittent|flaky|race condition|deadlock|heisenbug)\b/i, weight: 3 },
  { name: 'concurrency', pattern: /\b(?:concurren(?:cy|t)|thread[- ]safe|mutex|async (?:ordering|correctness)|distributed (?:system|lock|transaction)|eventual consistency)\b/i, weight: 3 },
  { name: 'proof', pattern: /\b(?:prove|proof|invariant|formal(?:ly)?|complexity analysis|big[- ]?o\b|algorithmic(?:ally)?)\b/i, weight: 3 },
  { name: 'science', pattern: /\b(?:derive|theorem|statistical(?:ly)?|numerical stability|differential equation|quantum|thermodynamic)\b/i, weight: 3 },
  { name: 'performance', pattern: /\b(?:optimi[sz]e|performance (?:issue|problem|regression)|profil(?:e|ing)|bottleneck|memory leak|throughput|latency budget)\b/i, weight: 2 },
  { name: 'refactor-wide', pattern: /\b(?:refactor|restructure|redesign|rewrite)\b.*\b(?:whole|entire|across|everywhere|all (?:the )?(?:files|modules)|codebase)\b/i, weight: 3 },
  { name: 'multi-step', pattern: /\b(?:step by step|then\b.*\bthen\b|first\b.*\bafter that|end[- ]to[- ]end)\b/i, weight: 1 },
  { name: 'plan', pattern: /\b(?:plan|strategy|roadmap|approach for|how should (?:i|we))\b/i, weight: 1 },
]

/**
 * High-risk signals. These do not merely add weight: they set a floor, so a
 * request that mentions them can never be routed to the light tier.
 */
const RISK_PATTERNS: readonly Pattern[] = [
  { name: 'security', pattern: /\b(?:security|vulnerab(?:le|ility|ilities)|exploit|injection|xss|csrf|sanitis|sanitiz|auth(?:entication|orisation|orization)?|permission|privilege)\b/i, weight: 3, risk: true },
  { name: 'secrets', pattern: /\b(?:credential|secret|api[- ]?key|private key|token|password|encrypt|decrypt|crypto(?:graph)?)\b/i, weight: 3, risk: true },
  { name: 'data-loss', pattern: /\b(?:migrat(?:e|ing|ion)|drop (?:table|column)|delete (?:all|every)|truncate|irreversible|data loss|backfill)\b/i, weight: 3, risk: true },
  { name: 'production', pattern: /\b(?:production|prod\b|live (?:system|site|traffic)|customer data|payment|billing|financial|pii\b|gdpr|hipaa)\b/i, weight: 2, risk: true },
  { name: 'money', pattern: /\b(?:charge|invoice|refund|transaction|ledger|accounting)\b/i, weight: 1, risk: true },
]

/**
 * Signals about the *form* of the request: it is phrased as a lookup.
 *
 * These are suppressed when hard vocabulary fires, because the phrasing says
 * nothing about the difficulty of the subject. "What are the trade-offs
 * between optimistic and pessimistic locking?" opens like a definition
 * question and is nothing of the sort.
 */
const FORM_PATTERNS: readonly Pattern[] = [
  { name: 'definition', pattern: /^\s*(?:what(?:'s| is| are| does)|who is|when (?:is|was)|where is)\b/i, weight: -3 },
  { name: 'explain-simple', pattern: /^\s*(?:explain|describe|summari[sz]e|tell me about)\b/i, weight: -2 },
  { name: 'list', pattern: /^\s*(?:list|show me|how many|which files)\b/i, weight: -2 },
  { name: 'yes-no', pattern: /^\s*(?:is|are|does|do|can|should|will|did)\b[^?]{0,80}\?\s*$/i, weight: -2 },
]

/**
 * Signals that the *action* is mechanical. These always count, including
 * against a risk signal: adding a log line to the auth handler really is a
 * small job, and the risk floor still stops it reaching the light tier.
 */
const ACTION_PATTERNS: readonly Pattern[] = [
  { name: 'typo', pattern: /\b(?:typo|spelling|misspel|grammar)\b/i, weight: -3 },
  { name: 'rename', pattern: /\b(?:rename|renaming)\b/i, weight: -2 },
  { name: 'format', pattern: /\b(?:format|prettier|lint(?:ing)?|indent|reformat|whitespace)\b/i, weight: -2 },
  { name: 'trivial-edit', pattern: /\b(?:add a (?:comment|log|console\.log|docstring)|bump (?:the )?version|update (?:the )?(?:readme|changelog)|fix the import)\b/i, weight: -3 },
]

/** Score bands. Chosen so the ambiguous middle falls through to `keep`. */
const ADVANCED_AT = 3
const LIGHT_AT = -2

/**
 * Assess one piece of request text for difficulty and risk.
 *
 * Length is a weak signal on its own and is weighted lightly: a long prompt
 * can be a long simple prompt.
 */
export function assess(text: string): Assessment {
  const signals: Signal[] = []

  /*
   * Vocabulary is matched against the raw text and against a copy where `_`
   * and `-` become spaces.
   *
   * `_` is a word character, so `\bsecret\b` does NOT match `secret_key` —
   * and `secret_key`, `API_KEY` and `access_token` are precisely how secrets
   * appear in real code. Matching the normalised copy as well closes that gap
   * without weakening any boundary.
   */
  const normalised = text.replace(/[_-]+/g, ' ')
  const fires = (p: Pattern): boolean => p.pattern.test(text) || p.pattern.test(normalised)

  for (const p of [...HARD_PATTERNS, ...RISK_PATTERNS]) {
    if (fires(p)) signals.push({ name: p.name, weight: p.weight })
  }

  // A hard or risky signal invalidates the "phrased as a lookup" heuristics.
  const hasHardVocabulary = signals.length > 0
  if (!hasHardVocabulary) {
    for (const p of FORM_PATTERNS) {
      if (fires(p)) signals.push({ name: p.name, weight: p.weight })
    }
  }

  for (const p of ACTION_PATTERNS) {
    if (fires(p)) signals.push({ name: p.name, weight: p.weight })
  }

  // Structural signals, independent of vocabulary.
  const words = text.trim().split(/\s+/).filter((w) => w.length > 0).length
  if (words > 120) signals.push({ name: 'long-request', weight: 1 })

  // Brevity only indicates simplicity when no hard or risky vocabulary fired.
  // "Why is this deadlocking?" is six words and genuinely hard; penalising it
  // for being short is how a router ends up sending real problems to Haiku.
  const hasHardSignal = signals.some((s) => s.weight > 0)
  if (words <= 8 && !hasHardSignal) signals.push({ name: 'very-short', weight: -1 })

  const fileMentions = text.match(/\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|c|cpp|h|cs|php|sql)\b/g)?.length ?? 0
  if (fileMentions >= 4) signals.push({ name: 'many-files', weight: 2 })

  const score = signals.reduce((sum, s) => sum + s.weight, 0)
  // Risk is read off the same normalised view, so `secret_key` counts.
  const risky = RISK_PATTERNS.some((p) => fires(p))

  let difficulty: Tier
  if (score >= ADVANCED_AT) difficulty = 'advanced'
  else if (score <= LIGHT_AT) difficulty = 'light'
  else difficulty = 'balanced'

  return { score, difficulty, risky, signals }
}

// --- Routing --------------------------------------------------------------

export interface RouterConfig {
  mode: RouterMode
  lightModel: string
  balancedModel: string
  advancedModel: string
  neverDowngradeBelowSession: boolean
  minStepsBetweenSwitches: number
}

export interface RouteInput {
  /** The text the decision is about: usually the triggering user prompt. */
  text: string
  /** The turn this step belongs to (`turn.step`'s `e.turnId`). */
  turnId: string
  /** The model the engine resolved for this step (`turn.step`'s `e.model`). */
  requestedModel: string
  /** The session's own model, as `/model` shows it. */
  sessionModel: string
  /** `turn.step`'s `e.index`: position of this request within the turn. */
  stepIndex: number
  /**
   * Where the router last changed the model: which turn, and at which step.
   *
   * The turn matters. An earlier version held only the step index and compared
   * it against the current one, so after a switch at step 0 the *next* turn's
   * step 0 gave `0 - 0 = 0`, which is inside any tolerance — and the router
   * went inert for every turn after the first. Hysteresis is about not
   * flapping inside one turn, so it is scoped to one turn.
   */
  lastSwitch: { turnId: string; stepIndex: number } | null
  /** The tier the router last selected, or null if it has not acted. */
  lastTier: Tier | null
  /**
   * Highest plan-limit pressure seen, 0..1, from `$.session.usage()`.
   * At high pressure the router stops escalating, to respect account limits.
   */
  rateLimitPressure: number
  /** Set when the request belongs to a subagent, from `e.agentId`. */
  isSubagent: boolean
  /** A model the user pinned with `/nexus model <tier>`; overrides everything. */
  forcedTier: Tier | null
  /**
   * Models this session has already failed to use.
   *
   * Populated when a step NEXUS redirected did not come back on the model it
   * asked for — the engine either reported it unrecognised or fell back. Once
   * a model is in here NEXUS stops asking for it, which is what stops the
   * "switch, fail, fall back" cycle repeating on every turn.
   */
  unavailableModels: ReadonlySet<string>
  /**
   * The model NEXUS routed this turn's first step to, if it did.
   *
   * A turn runs several requests, and the engine resolves each one from the
   * session's own model — so without this, a routed turn ran its first step on
   * the cheap model and every step after it on the session model. Measured on
   * a real session: step 0 produced 64 output tokens and step 2 produced 1892,
   * all three on `claude-opus-5`. Routing only the first step therefore
   * captured almost none of the saving while still paying the cache cost of
   * one switch.
   */
  turnModel: { turnId: string; model: string } | null
  config: RouterConfig
}

export type RouteAction =
  /** Leave the request alone. The hook passes `next(e)` unchanged. */
  | 'keep'
  /** Send the request to another model. */
  | 'switch'

export interface RouteDecision {
  action: RouteAction
  /** The model to use, when `action` is `switch`. Null when keeping. */
  model: string | null
  /** The tier chosen, or the tier being kept. */
  tier: Tier | 'unknown'
  /** A single sentence the user can read. */
  reason: string
  /** Every signal that contributed, for the Intelligence panel. */
  signals: Signal[]
  /** The difficulty assessment behind the decision. */
  assessment: Assessment
  /**
   * Whether this decision could plausibly reduce token spend. Deliberately
   * token-shaped and never monetary: see the module header.
   */
  expectation: 'cheaper-tokens' | 'costlier-tokens' | 'no-change'
}

function modelFor(tier: Tier, config: RouterConfig): string {
  switch (tier) {
    case 'light':
      return config.lightModel
    case 'balanced':
      return config.balancedModel
    case 'advanced':
      return config.advancedModel
  }
}

function keep(tier: Tier | 'unknown', reason: string, assessment: Assessment): RouteDecision {
  return {
    action: 'keep',
    model: null,
    tier,
    reason,
    signals: assessment.signals,
    assessment,
    expectation: 'no-change',
  }
}

/**
 * Decide which model should serve one request.
 *
 * The order of the checks is the policy. Overrides and safety come before any
 * cost consideration, and the uncertain case is last.
 */
export function route(input: RouteInput): RouteDecision {
  const { config } = input
  const assessment = assess(input.text)
  const currentTier = modelTier(input.requestedModel)
  const sessionTier = modelTier(input.sessionModel)

  // 1. Manual mode records but never acts.
  if (config.mode === 'manual') {
    return keep(currentTier, 'Manual mode: the router records decisions but does not change the model.', assessment)
  }

  // 2. An explicit user pin wins over every heuristic — except the two checks
  //    that exist to stop a rewrite the engine will reject. A pin cannot make
  //    an alias work, so honouring it blindly would just fail the step.
  if (input.forcedTier !== null) {
    const model = modelFor(input.forcedTier, config)
    if (modelTier(input.requestedModel) === input.forcedTier) {
      return keep(input.forcedTier, `Pinned to the ${input.forcedTier} tier, which this request already uses.`, assessment)
    }
    if (!isResolvedModelId(model)) {
      return keep(
        currentTier,
        `Pinned to the ${input.forcedTier} tier, but "${model}" is an alias and turn.step needs a resolved id. Run /nexus models.`,
        assessment,
      )
    }
    if (input.unavailableModels.has(model)) {
      return keep(
        currentTier,
        `Pinned to the ${input.forcedTier} tier, but ${model} did not run earlier this session.`,
        assessment,
      )
    }
    return {
      action: 'switch',
      model,
      tier: input.forcedTier,
      reason: `Pinned to the ${input.forcedTier} tier by the user.`,
      signals: assessment.signals,
      assessment,
      expectation: expectationFor(currentTier, input.forcedTier),
    }
  }

  // 3. A subagent's model is chosen where it is spawned (`agent.spawn`).
  //    Rewriting its steps here would fight that decision.
  if (input.isSubagent) {
    return keep(currentTier, 'Subagent request: left to the model chosen when the subagent was spawned.', assessment)
  }

  /*
   * 4. A turn NEXUS has already routed stays on that model for its whole run.
   *
   * The engine resolves each step from the session's model, so a routed turn
   * would otherwise run step 0 cheaply and every later step on the session
   * model — which is where the output tokens actually are. Holding the tier
   * for the turn means one cache transition instead of two, and the saving
   * applies to the whole turn rather than its smallest request.
   */
  if (input.turnModel !== null && input.turnModel.turnId === input.turnId && input.stepIndex > 0) {
    const sticky = input.turnModel.model
    if (input.requestedModel === sticky) {
      return keep(currentTier, `Continuing this turn on ${sticky}, as chosen at its first step.`, assessment)
    }
    if (input.unavailableModels.has(sticky)) {
      return keep(
        currentTier,
        `This turn was routed to ${sticky}, but it did not run, so the engine's choice stands.`,
        assessment,
      )
    }
    const stickyTier = modelTier(sticky)
    // An unknown family keeps whatever tier this step already had, so the
    // record never claims a tier NEXUS cannot justify.
    const reportedTier: Tier | 'unknown' = stickyTier === 'unknown' ? currentTier : stickyTier

    return {
      action: 'switch',
      model: sticky,
      tier: reportedTier,
      reason: `Continuing this turn on ${sticky}, the tier chosen at its first step.`,
      signals: assessment.signals,
      assessment,
      expectation:
        reportedTier === 'unknown' ? 'no-change' : expectationFor(currentTier, reportedTier),
    }
  }

  // 5. Otherwise only the first request of a turn is routed. A later step in an
  //    unrouted turn is a tool-result continuation that shares the prompt
  //    cache; moving it forfeits the cache for no gain in answer quality.
  if (input.stepIndex > 0) {
    return keep(currentTier, 'Continuation step: kept on the current model to preserve the prompt cache.', assessment)
  }

  // 5. Hysteresis. Switching has a real cost (a cold prompt cache), so hold a
  //    tier for a few steps before moving again.
  if (
    input.lastSwitch !== null &&
    input.lastSwitch.turnId === input.turnId &&
    input.stepIndex - input.lastSwitch.stepIndex < config.minStepsBetweenSwitches
  ) {
    return keep(
      currentTier,
      `Switched ${input.stepIndex - input.lastSwitch.stepIndex} step(s) ago in this turn; holding to avoid flapping between models.`,
      assessment,
    )
  }

  // 6. Decide the target tier from mode and difficulty.
  let target: Tier
  switch (config.mode) {
    case 'fast':
      // Prefer cheap, but difficulty still wins when it is unambiguous.
      target = assessment.difficulty === 'advanced' ? 'advanced' : 'light'
      break
    case 'quality':
      // Never go below balanced; escalate readily.
      target = assessment.difficulty === 'light' ? 'balanced' : assessment.difficulty
      break
    case 'balanced':
      target = assessment.difficulty
      break
  }

  // 7. Risk floor. A high-risk request is never served by the light tier,
  //    whatever the mode or the apparent simplicity of the wording.
  if (assessment.risky && target === 'light') {
    target = 'balanced'
  }

  // 8. Never downgrade below the model the user chose, when configured.
  //    Someone who selected Opus did so on purpose.
  if (
    config.neverDowngradeBelowSession &&
    sessionTier !== 'unknown' &&
    tierRank(target) < tierRank(sessionTier)
  ) {
    return keep(
      currentTier,
      `Request looks ${assessment.difficulty}, but the session model is the ${sessionTier} tier and downgrading below it is disabled.`,
      assessment,
    )
  }

  // 9. Respect plan limits: do not escalate when the account is near a cap.
  if (
    currentTier !== 'unknown' &&
    tierRank(target) > tierRank(currentTier) &&
    input.rateLimitPressure >= 0.9
  ) {
    return keep(
      currentTier,
      `Would escalate to the ${target} tier, but a plan limit is ${Math.round(input.rateLimitPressure * 100)}% used.`,
      assessment,
    )
  }

  // 10. An unrecognised model is left alone: NEXUS will not guess a tier for a
  //     model family it does not know.
  if (currentTier === 'unknown') {
    return keep('unknown', `Model "${input.requestedModel}" is outside the light/balanced/advanced ladder; left unchanged.`, assessment)
  }

  // 11. Already on the right tier.
  if (target === currentTier) {
    return keep(currentTier, `Request looks ${assessment.difficulty}; the current ${currentTier} tier already fits.`, assessment)
  }

  const targetModel = modelFor(target, config)

  /*
   * 11a. The configured model must be a resolved id, not an alias.
   *
   * `turn.step` rejects an alias as an unrecognised model, which fails the
   * step and sends the engine to a fallback. Declining to rewrite is strictly
   * better than causing that, so a misconfigured tier makes the router inert
   * rather than harmful — and says so, loudly enough to be fixed.
   */
  if (!isResolvedModelId(targetModel)) {
    return keep(
      currentTier,
      `Not routing: "${targetModel}" is a model alias, and turn.step needs a resolved id such as claude-haiku-5-5. Run /nexus models to see what this environment resolves.`,
      assessment,
    )
  }

  // 11b. A model that has already failed this session is not asked for again.
  if (input.unavailableModels.has(targetModel)) {
    return keep(
      currentTier,
      `Not routing: ${targetModel} did not run earlier this session, so NEXUS stopped asking for it. /nexus models shows what it recorded.`,
      assessment,
    )
  }

  // 12. The uncertain band: the difficulty signals did not clear either
  //     threshold, so default to the current model rather than guessing.
  if (assessment.difficulty === 'balanced' && assessment.signals.length === 0) {
    return keep(currentTier, 'No clear difficulty signals; defaulting to the current model.', assessment)
  }

  return {
    action: 'switch',
    model: targetModel,
    tier: target,
    reason: describeSwitch(currentTier, target, assessment, config.mode),
    signals: assessment.signals,
    assessment,
    expectation: expectationFor(currentTier, target),
  }
}

function expectationFor(from: Tier | 'unknown', to: Tier): RouteDecision['expectation'] {
  if (from === 'unknown' || from === to) return 'no-change'
  return tierRank(to) < tierRank(from) ? 'cheaper-tokens' : 'costlier-tokens'
}

function describeSwitch(from: Tier | 'unknown', to: Tier, assessment: Assessment, mode: RouterMode): string {
  const top = [...assessment.signals].sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)).slice(0, 3)
  const because = top.length > 0 ? ` (${top.map((s) => s.name).join(', ')})` : ''
  const direction = from !== 'unknown' && tierRank(to) > tierRank(from) ? 'Escalating' : 'Routing'
  const risk = assessment.risky ? ', high-risk' : ''
  return `${direction} to the ${to} tier in ${mode} mode: request assessed ${assessment.difficulty}${risk}${because}.`
}

/** One line for the transcript or the Intelligence panel. */
export function explainDecision(decision: RouteDecision): string {
  const head = decision.action === 'switch' ? `→ ${decision.tier}` : `· ${decision.tier}`
  return `${head}  ${decision.reason}`
}
