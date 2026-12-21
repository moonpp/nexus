/**
 * Normalises `$.model.complete`'s reply across Claude Code versions.
 *
 * The return shape differs between builds (ENVIRONMENT.md §4):
 *
 *   - the declarations published for 2.1.277:  `Promise<string>`
 *   - the current mods API documentation:      `{ isAnswered, text, reason? }`
 *
 * The declarations carry an explicit "EARLY ACCESS: this surface may change
 * between releases without notice" warning, so NEXUS normalises rather than
 * picking a side. Guessing wrong would mean a module that silently does
 * nothing on half the builds in the wild.
 *
 * This is a PURE function that takes the already-resolved value. It does not
 * receive `$`. That is deliberate: `claude plugin validate` rejects a hooks
 * module that passes `$` to a function imported from another file, so the
 * `$.model.complete(...)` call itself stays in `register.ts` and only its
 * result is handed here.
 */

export interface Completion {
  /** True when a usable reply came back. */
  isAnswered: boolean
  /** The reply text. Empty string when `isAnswered` is false. */
  text: string
  /** Why there is no reply, when the build reports one. */
  reason?: string
  /** Which shape the reply arrived in, recorded for diagnostics. */
  shape: 'string' | 'object' | 'unknown'
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

/**
 * Turn whatever `$.model.complete` resolved to into a single shape.
 *
 * A model-call failure is reported as `isAnswered: false` rather than thrown,
 * matching the documented contract ("a Claude API failure doesn't reject the
 * call, so check `r.isAnswered`"). Callers must handle the unanswered case;
 * no NEXUS module treats an unanswered completion as a verification pass.
 */
export function normaliseCompletion(raw: unknown): Completion {
  // Shape 1: the reply text directly.
  const direct = asString(raw)
  if (direct !== null) {
    const text = direct.trim()
    return text.length > 0
      ? { isAnswered: true, text: direct, shape: 'string' }
      : { isAnswered: false, text: '', reason: 'empty reply', shape: 'string' }
  }

  // Shape 2: an object carrying the reply and an answered flag.
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>
    const text = asString(record['text']) ?? ''
    const flag = record['isAnswered']
    const reason = asString(record['reason'])

    // Trust an explicit flag when the build sets one; otherwise infer from text.
    const isAnswered = typeof flag === 'boolean' ? flag : text.trim().length > 0

    const result: Completion = { isAnswered, text: isAnswered ? text : '', shape: 'object' }
    if (!isAnswered) result.reason = reason ?? 'model did not answer'
    return result
  }

  return {
    isAnswered: false,
    text: '',
    reason: `unrecognised completion shape: ${typeof raw}`,
    shape: 'unknown',
  }
}

/**
 * Highest plan-limit pressure in a `$.session.usage()` reply, as 0..1.
 *
 * Returns 0 when the build reports no rate limits, so a missing field can
 * never make the router behave as though a limit were exhausted.
 */
export function rateLimitPressure(usage: unknown): number {
  if (typeof usage !== 'object' || usage === null) return 0
  const limits = (usage as Record<string, unknown>)['rateLimits']
  if (!Array.isArray(limits)) return 0

  let worst = 0
  for (const entry of limits) {
    if (typeof entry !== 'object' || entry === null) continue
    const percent = (entry as Record<string, unknown>)['percentUsed']
    if (typeof percent !== 'number' || !Number.isFinite(percent)) continue
    // Builds may report 0..1 or 0..100; normalise both.
    const fraction = percent > 1 ? percent / 100 : percent
    if (fraction > worst) worst = fraction
  }

  return Math.max(0, Math.min(1, worst))
}

/** Context-window fill from `$.session.usage()`, as 0..1, or null if absent. */
export function contextPressure(usage: unknown): number | null {
  if (typeof usage !== 'object' || usage === null) return null
  const context = (usage as Record<string, unknown>)['context']
  if (typeof context !== 'object' || context === null) return null

  const record = context as Record<string, unknown>
  const percent = record['percent']
  if (typeof percent === 'number' && Number.isFinite(percent)) {
    return Math.max(0, Math.min(1, percent > 1 ? percent / 100 : percent))
  }

  const tokens = record['tokens']
  const window = record['window']
  if (typeof tokens === 'number' && typeof window === 'number' && window > 0) {
    return Math.max(0, Math.min(1, tokens / window))
  }

  return null
}
