import { isResolvedModelId } from './models.ts'

/**
 * NEXUS settings: module toggles and per-module options.
 *
 * Pure. No mods API use here — `adapters/store.ts` loads and persists these.
 * Every module can be turned off independently (definition of done #8); when a
 * module is off its hook returns `next(e)` untouched, so Claude Code behaves
 * exactly as it would without NEXUS installed.
 */

/** The ten NEXUS modules, in the order they appear in the brief. */
export const MODULE_IDS = [
  'promptArchitect',
  'router',
  'workspace',
  'dashboard',
  'critic',
  'guardian',
  'economist',
  'navigator',
  'verifier',
  'timeMachine',
] as const

export type ModuleId = (typeof MODULE_IDS)[number]

/** How Prompt Architect applies a correction. */
export type PromptMode =
  /** Rewrite silently; show nothing. */
  | 'auto'
  /** Rewrite, and print the original and the revision. The default. */
  | 'review'
  /**
   * Review-first: show both and ask before anything is sent. The prompt waits
   * for the answer. Dismissing the question, or a `claude -p` run with nobody
   * to ask, sends the prompt exactly as typed.
   */
  | 'confirm'
  /** Analyse and report only; never change the prompt. */
  | 'off'

/** How the router picks a model. */
export type RouterMode =
  /** Prefer the cheapest tier that can plausibly do the job. */
  | 'fast'
  /** Route by assessed difficulty (the default). */
  | 'balanced'
  /** Never route below the session model; escalate when warranted. */
  | 'quality'
  /** Never change the model; record what it would have done. */
  | 'manual'

/** What Guardian does when a rule matches. */
export type GuardianAction = 'ask' | 'deny' | 'warn'

export interface PromptArchitectSettings {
  mode: PromptMode
  /** Skip prompts at or under this many characters — short prompts are usually deliberate. */
  minLength: number
  /** Allow a model call to restructure a prompt. Off by default: deterministic only. */
  allowModelAssist: boolean
}

/*
 * The three tier models.
 *
 * These must be **resolved model ids, not aliases**. `turn.step` rejects an
 * alias as an unrecognised model: the step fails and the engine falls back,
 * which is worse than not routing at all. Confirmed on 2.1.295 — see
 * `router.ts`'s `isResolvedModelId` and docs/VERIFICATION.md.
 *
 * The defaults are the ids this environment resolved on 2026-10-09:
 *
 *     haiku  -> claude-haiku-5-5
 *     sonnet -> claude-sonnet-5-5
 *     opus   -> claude-opus-5-5
 *
 * They are environment-specific. A different plan, provider or Claude Code
 * version resolves different ids (this machine's *session* model was
 * `claude-opus-5`, which is not what the `opus` alias resolves to). Run
 * `/nexus models` to see what NEXUS has actually observed here, and set these
 * from that rather than from memory. A value NEXUS cannot recognise as an id
 * makes the router decline to act, with the reason stated.
 */
export interface RouterSettings {
  mode: RouterMode
  /** Resolved model id for the lightweight tier. Not an alias. */
  lightModel: string
  /** Resolved model id for the balanced tier. Not an alias. */
  balancedModel: string
  /** Resolved model id for the advanced tier. Not an alias. */
  advancedModel: string
  /**
   * Never route *below* the session's own model.
   *
   * Off by default. Routing simple requests down a tier is the router's main
   * purpose, and turning this on makes it nearly inert for anyone whose
   * session model is already Sonnet or Opus. Turn it on if you want your
   * explicit `/model` choice to be a hard floor. Either way the risk floor in
   * `router.ts` still prevents high-risk work being downgraded, and `explain`
   * means a downgrade is never silent.
   */
  neverDowngradeBelowSession: boolean
  /**
   * Minimum steps to hold a tier before switching again. Switching forfeits the
   * prompt cache, so flapping costs more than it saves.
   */
  minStepsBetweenSwitches: number
  /** Print a one-line explanation of each routing decision. */
  explain: boolean
}

export interface GuardianSettings {
  /** What to do about a destructive shell command. */
  destructiveCommands: GuardianAction
  /** What to do about a write that lands outside the project root. */
  outsideProject: GuardianAction
  /** Redact secret-shaped strings from stored graph records and logs. */
  redactSecrets: boolean
  /**
   * Redact secrets inside tool *results* too. Off by default: it can corrupt a
   * result the task legitimately needs.
   */
  redactToolResults: boolean
}

export interface WorkspaceSettings {
  /** Maximum nodes kept in memory and on disk for one session. */
  maxNodes: number
  /** Keep graph records for this many days. 0 disables persistence entirely. */
  retentionDays: number
  /** Record prompt and result text on nodes. Off keeps only metadata. */
  storeContent: boolean
}

export interface EconomistSettings {
  /**
   * Price table in USD per million tokens, keyed by a substring of the model id
   * the API reports. Empty by default: NEXUS ships no prices, because they
   * change and because a subscription plan is not billed per token.
   */
  pricesPerMTok: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>
  /**
   * How this account is billed, which decides whether a cost figure means
   * anything.
   *
   * `unknown` by default and never guessed: on a subscription the marginal
   * cost of a request is zero and the real constraint is the rate limit, so
   * presenting a dollar figure would be misleading. Set it with
   * `/nexus plan api` or `/nexus plan subscription`.
   */
  plan: 'api' | 'subscription' | 'unknown'
}

export interface CriticSettings {
  /** Run deterministic checks (tests, types, lint signals) before any model call. */
  deterministicOnly: boolean
}

/**
 * Persisting the session to disk, for a reader outside Claude Code.
 *
 * Off by default, and deliberately so: this is the only part of NEXUS that
 * writes a record of a session that outlives it. Nothing is written until the
 * user runs `/nexus journal on`.
 */
export interface JournalSettings {
  /** Nothing is written while this is false. */
  enabled: boolean
  /**
   * Where segments go. Empty means `<project root>/.nexus/journal`.
   *
   * Project-local by default rather than under Claude Code's configuration
   * directory: a journal can contain prompt text, and the user should be able
   * to see, read and delete it without hunting for it. `/nexus journal where`
   * prints the path, and enabling the journal says to add it to `.gitignore`.
   */
  directory: string
  /**
   * Also write a segment after every step, not just every completed turn.
   *
   * Off by default. It cuts streaming latency for a reader at the cost of
   * more, smaller writes.
   */
  perStep: boolean
  /**
   * Stop writing once this session has written this many bytes.
   *
   * A ceiling, not a target. Reaching it disables the journal for the rest of
   * the session and says so, rather than filling the disk quietly.
   */
  maxSessionBytes: number
  /**
   * Days after which a segment is *reported* stale by `/nexus journal stale`.
   *
   * NEXUS cannot delete it: the mods filesystem API has read, write, list,
   * exists, stat and ancestors — and no remove. So retention here is a report
   * plus `/nexus journal erase`, which overwrites segment contents with a
   * tombstone. Removing the directory itself is the user's to do, and
   * `/nexus journal stale` prints the command.
   */
  retentionDays: number
}

export interface NexusSettings {
  enabled: Record<ModuleId, boolean>
  /**
   * Values `mergeSettings` had to repair while loading, each a sentence the
   * user can read. Empty on a clean load. Not persisted: it describes this
   * load, not the stored state.
   */
  migrations?: string[]
  promptArchitect: PromptArchitectSettings
  router: RouterSettings
  guardian: GuardianSettings
  workspace: WorkspaceSettings
  economist: EconomistSettings
  critic: CriticSettings
  journal: JournalSettings
}

/**
 * Defaults are deliberately conservative: the modules that can change what
 * Claude Code does (router, critic, time machine) start disabled or in a
 * non-mutating mode, and the observe-only modules start on.
 */
export const DEFAULT_SETTINGS: NexusSettings = {
  enabled: {
    promptArchitect: true,
    router: false,
    workspace: true,
    dashboard: true,
    critic: false,
    guardian: true,
    economist: true,
    navigator: true,
    verifier: false,
    timeMachine: false,
  },
  promptArchitect: {
    mode: 'review',
    minLength: 25,
    allowModelAssist: false,
  },
  router: {
    mode: 'balanced',
    lightModel: 'claude-haiku-5-5',
    balancedModel: 'claude-sonnet-5-5',
    advancedModel: 'claude-opus-5-5',
    neverDowngradeBelowSession: false,
    minStepsBetweenSwitches: 2,
    explain: true,
  },
  guardian: {
    destructiveCommands: 'ask',
    outsideProject: 'ask',
    redactSecrets: true,
    redactToolResults: false,
  },
  workspace: {
    maxNodes: 5000,
    retentionDays: 14,
    /*
     * Metadata only, by default.
     *
     * The graph and the journal are far more useful than they are risky, but
     * the risk is specific: prompt and answer text is the one thing NEXUS
     * holds that the user would mind leaving their machine. Counting what
     * happened needs none of it — model decisions, tool calls, file paths,
     * relationships and token usage are all unaffected by this flag.
     *
     * So the default is the cautious one and `/nexus content on` is a
     * deliberate act. An explicit `true` already in a user's store still
     * wins: `mergeSettings` applies stored values over these defaults, so
     * flipping this changes fresh installs only.
     */
    storeContent: false,
  },
  economist: {
    pricesPerMTok: {},
    plan: 'unknown',
  },
  critic: {
    deterministicOnly: true,
  },
  journal: {
    // Off. A session leaves no trace on disk unless the user asks it to.
    enabled: false,
    directory: '',
    perStep: false,
    // 64 MiB. Generous for text segments, and still a ceiling.
    maxSessionBytes: 64 * 1024 * 1024,
    retentionDays: 14,
  },
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Deep clone of plain JSON data.
 *
 * A JSON round-trip rather than `structuredClone`, because the hooks module
 * runs in an environment of its own — no Node, no DOM — and the mods
 * documentation lists only a specific set of web globals as available.
 * Settings are plain JSON by construction, so this is lossless for them.
 */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * Merge stored settings over the defaults, one level into each section.
 *
 * Unknown keys are dropped and a value of the wrong type falls back to the
 * default, so a corrupt or hand-edited settings file degrades to defaults
 * instead of throwing inside a hook.
 */
export function mergeSettings(stored: unknown): NexusSettings {
  const base: NexusSettings = cloneJson(DEFAULT_SETTINGS)
  if (!isPlainObject(stored)) return base

  const storedEnabled = stored['enabled']
  if (isPlainObject(storedEnabled)) {
    for (const id of MODULE_IDS) {
      const v = storedEnabled[id]
      if (typeof v === 'boolean') base.enabled[id] = v
    }
  }

  const migrations: string[] = []

  for (const section of [
    'promptArchitect',
    'router',
    'guardian',
    'workspace',
    'economist',
    'critic',
    'journal',
  ] as const) {
    const incoming = stored[section]
    if (!isPlainObject(incoming)) continue
    const target = base[section] as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(incoming)) {
      if (!(key in target)) continue
      const current = target[key]
      // Only accept a replacement of the same broad shape as the default.
      const sameShape =
        typeof current === typeof value &&
        Array.isArray(current) === Array.isArray(value) &&
        (current === null) === (value === null)
      if (sameShape) target[key] = value
    }
  }

  /*
   * Repair a stored tier model that is an alias.
   *
   * Necessary, not cosmetic. NEXUS shipped with `lightModel: 'haiku'`, and a
   * store written by that version overrides the corrected default — so the
   * first real session after the fix would still have carried the broken
   * value, and the router would have sat inert with a confusing message. A
   * value that cannot work is replaced by the default that can, and the
   * substitution is reported rather than done silently.
   */
  const tiers: ('lightModel' | 'balancedModel' | 'advancedModel')[] = [
    'lightModel',
    'balancedModel',
    'advancedModel',
  ]
  for (const tier of tiers) {
    const configured = base.router[tier]
    if (isResolvedModelId(configured)) continue
    const fallback = DEFAULT_SETTINGS.router[tier]
    base.router[tier] = fallback
    migrations.push(
      `router.${tier} was "${configured}", which is a model alias that turn.step rejects; using ${fallback} instead`,
    )
  }

  /*
   * Repair a journal byte ceiling that cannot do its job.
   *
   * A stored 0 or a negative number would disable the journal on its first
   * write while reporting itself as enabled — the kind of silent
   * contradiction the tier-alias repair above exists to prevent.
   */
  if (!Number.isFinite(base.journal.maxSessionBytes) || base.journal.maxSessionBytes < MIN_JOURNAL_BYTES) {
    const was = base.journal.maxSessionBytes
    base.journal.maxSessionBytes = DEFAULT_SETTINGS.journal.maxSessionBytes
    migrations.push(
      `journal.maxSessionBytes was ${JSON.stringify(was)}, which is below the ${MIN_JOURNAL_BYTES}-byte minimum; using ${base.journal.maxSessionBytes} instead`,
    )
  }
  if (!Number.isFinite(base.journal.retentionDays) || base.journal.retentionDays < 0) {
    const was = base.journal.retentionDays
    base.journal.retentionDays = DEFAULT_SETTINGS.journal.retentionDays
    migrations.push(
      `journal.retentionDays was ${JSON.stringify(was)}, which is not a number of days; using ${base.journal.retentionDays} instead`,
    )
  }

  return { ...base, migrations }
}

/**
 * The smallest useful journal ceiling.
 *
 * One session segment plus one turn segment is a few KB; anything under this
 * would stop the journal before it recorded a single turn.
 */
export const MIN_JOURNAL_BYTES = 64 * 1024

/** True when the module may act. Everything else in NEXUS checks this first. */
export function isEnabled(settings: NexusSettings, id: ModuleId): boolean {
  return settings.enabled[id]
}
