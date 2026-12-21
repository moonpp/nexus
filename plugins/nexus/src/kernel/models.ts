/**
 * Model identifiers: aliases versus resolved ids.
 *
 * This lives in the kernel because two layers need it — the router, to decide
 * what it may ask for, and the settings loader, to migrate a stored value that
 * would not work. Keeping it here avoids the settings module importing a
 * feature module.
 *
 * ## Why the distinction matters
 *
 * Reproduced on Claude Code 2.1.295: rewriting `turn.step`'s `model` to the
 * alias `haiku` makes the engine report
 *
 *     [claude-code:unrecognized_model] {"model":"haiku","query_source":"sdk"}
 *
 * the step fails, and the engine retries at the next index on a fallback model
 * (observed: `claude-opus-5` then `claude-opus-4-8`). The same rewrite with the
 * resolved id `claude-haiku-5-5` executed normally and answered.
 *
 * The declarations say so if the two are read side by side:
 * `ModelCompleteRequest.model` is documented as *"An alias (`haiku`) or a full
 * model id; resolved and allowlist-checked like a `--model` value"*, whereas
 * `TurnStepInput.model` is only *"as the engine resolved it"*. Alias acceptance
 * is documented where it applies, and is absent for `turn.step`.
 */

/**
 * The aliases Claude Code accepts for `--model`, `/model` and
 * `$.model.complete` — and which `turn.step` does not accept.
 *
 * Taken from the model configuration documentation, not guessed.
 */
export const KNOWN_ALIASES: ReadonlySet<string> = new Set([
  'default',
  'best',
  'fable',
  'sonnet',
  'opus',
  'haiku',
  'opusplan',
])

/**
 * Whether a string is a resolved model id, as `turn.step` requires.
 *
 * Conservative by design: anything it is unsure about is treated as not an id,
 * so NEXUS declines to rewrite rather than risking a failed step and a
 * fallback. A real id carries a family and a version — `claude-haiku-5-5`,
 * `claude-haiku-4-5-20251001`, `us.anthropic.claude-sonnet-4-5-v1:0` — and an
 * alias does not.
 */
export function isResolvedModelId(model: string): boolean {
  // A `[1m]` suffix is a context-window request that may follow either an
  // alias or an id, so judge what it is attached to.
  const bare = model.trim().toLowerCase().replace(/\[1m\]$/, '')
  if (bare === '') return false
  if (KNOWN_ALIASES.has(bare)) return false
  // A version is what distinguishes an id from a bare family name.
  return bare.includes('-') && /\d/.test(bare)
}

// --- Safety-classifier fallbacks -----------------------------------------

/**
 * Normalise a model id for comparison: lower case, no `[1m]` suffix, no
 * trailing release date.
 *
 * `claude-haiku-4-5-20251001` and `claude-haiku-4-5` are the same model for
 * this purpose.
 */
function normaliseId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-\d{8}$/, '')
}

/**
 * The automatic fallbacks the model documentation describes for a request
 * flagged by a safety classifier.
 *
 * From the model configuration page:
 *
 *   | Model                          | Biology flag      | Cybersecurity flag  |
 *   | Fable 5.1, Fable 5, Opus 5.5   | Re-run on Opus 5  | Re-run on Opus 4.8  |
 *   | Sonnet 5.5                     | Ends with refusal | Re-run on Sonnet 5  |
 *   | Opus 5                         | Ends with refusal | Re-run on Opus 4.8  |
 *
 * Only these families run classifiers. Haiku has none listed, so a request for
 * Haiku that comes back on an Opus model is *not* a safety fallback — which is
 * the discrimination this table exists to make.
 */
const SAFETY_FALLBACKS: readonly { from: string; to: readonly string[] }[] = [
  { from: 'claude-fable-5-1', to: ['claude-opus-5', 'claude-opus-4-8'] },
  { from: 'claude-fable-5', to: ['claude-opus-5', 'claude-opus-4-8'] },
  { from: 'claude-opus-5-5', to: ['claude-opus-5', 'claude-opus-4-8'] },
  { from: 'claude-sonnet-5-5', to: ['claude-sonnet-5'] },
  { from: 'claude-opus-5', to: ['claude-opus-4-8'] },
]

/**
 * Whether `actual` answering a request for `requested` is a documented
 * safety-classifier fallback rather than evidence the model is unavailable.
 *
 * This distinction is the whole point: when a classifier re-runs a request on
 * a fallback model, the requested model **works perfectly well** — the
 * *content* was flagged. Recording it as unavailable would make NEXUS stop
 * using a healthy model for the rest of the session because one prompt
 * happened to mention something the classifier cares about.
 *
 * There is no per-step signal for this in the mods API. `TurnRefusal` exists
 * only for a turn that refused with no fallback to retry on; a successful
 * fallback looks like an ordinary answer on a different model. So the
 * documented pairs are the available evidence, and this returns false whenever
 * the pair is not one of them — erring toward "something went wrong" rather
 * than silently excusing a real failure.
 */
export function isSafetyFallback(requested: string, actual: string): boolean {
  const from = normaliseId(requested)
  const to = normaliseId(actual)
  if (from === to) return false
  for (const entry of SAFETY_FALLBACKS) {
    if (entry.from !== from) continue
    if (entry.to.includes(to)) return true
  }
  return false
}

/** The documented fallback targets for a model, for reporting. */
export function safetyFallbackTargets(model: string): readonly string[] {
  const from = normaliseId(model)
  return SAFETY_FALLBACKS.find((entry) => entry.from === from)?.to ?? []
}
