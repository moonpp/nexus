/**
 * Module 7 — Token Economist.
 *
 * Token counts in NEXUS are **measured**: they come from the `usage` object on
 * each `turn.step` result, in the API's own field names. Everything in this
 * file that turns those counts into money is an **estimate**, and the module's
 * job is to keep the two apart.
 *
 * Three rules, all from the brief:
 *
 *  1. **No prices ship with NEXUS.** `pricesPerMTok` is empty by default. List
 *     prices change, and a table baked into a plugin goes stale silently,
 *     which is worse than no number at all. The user configures their own.
 *
 *  2. **A subscription is not billed per token.** On a Pro or Max plan the
 *     marginal cost of a request is zero and the real constraint is the rate
 *     limit. So a cost figure is labelled as a list-price equivalent, never as
 *     a bill, and `plan: 'subscription'` suppresses the money entirely in
 *     favour of the rate-limit view.
 *
 *  3. **A counterfactual saving is not a saving.** "You saved $2 by routing to
 *     Haiku" requires assuming Haiku emitted the same number of tokens Opus
 *     would have, which is false — a different model writes a different answer,
 *     usually a different length. `compareTiers` therefore reports a *token*
 *     delta under an explicitly stated assumption, and refuses to present it
 *     as realised money.
 */

import type { UsageRecord, UsageTotals } from '../kernel/state.ts'

/** USD per million tokens, per token class. */
export interface Price {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Price table keyed by a substring of the model id the API reports. */
export type PriceTable = Record<string, Price>

/** How the account is billed, which decides whether money is meaningful. */
export type Plan =
  /** Billed per token against an API key. A cost estimate is meaningful. */
  | 'api'
  /** A Pro/Max/Team subscription. Marginal token cost is zero. */
  | 'subscription'
  /** Not known. NEXUS does not guess. */
  | 'unknown'

/**
 * Find the price for a model id.
 *
 * Matched on the longest configured key that the id contains, so a table can
 * carry both a family (`opus`) and a pinned version
 * (`claude-opus-5-20260101`) and the more specific entry wins.
 */
export function priceFor(modelId: string, prices: PriceTable): { key: string; price: Price } | null {
  const id = modelId.toLowerCase()
  let best: { key: string; price: Price } | null = null
  for (const [key, price] of Object.entries(prices)) {
    if (key.length === 0) continue
    if (!id.includes(key.toLowerCase())) continue
    if (best === null || key.length > best.key.length) best = { key, price }
  }
  return best
}

const PER_MILLION = 1_000_000

/** Cost of one model's usage at a given price, in USD. */
export function costOf(
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
  price: Price,
): number {
  return (
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cacheRead +
      usage.cacheWrite * price.cacheWrite) /
    PER_MILLION
  )
}

export interface ModelEstimate {
  model: string
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** USD at the configured price, or null when no price is configured. */
  usd: number | null
  /** Which price-table key was used. */
  priceKey: string | null
}

export interface CostEstimate {
  /** Per model, newest-first by spend. */
  models: ModelEstimate[]
  /** Summed USD across models that had a price, or null when none did. */
  totalUsd: number | null
  /** Models seen with no configured price. */
  unpriced: string[]
  /**
   * What this figure is. Always read this before showing `totalUsd`.
   *
   *  - `no-prices`: nothing configured; show token counts only.
   *  - `subscription`: prices exist but the plan is a subscription, so the
   *    number is a list-price equivalent and not an amount owed.
   *  - `list-price-estimate`: an API-billed account at configured prices. Still
   *    an estimate: it excludes anything NEXUS cannot see.
   */
  basis: 'no-prices' | 'subscription' | 'list-price-estimate'
  /** Plain-language caveats to show beside any number. */
  caveats: string[]
}

/**
 * Estimate what the measured tokens would cost.
 *
 * Returns `basis` rather than only a number, because the number means
 * different things on different plans and the caller must say which.
 */
export function estimate(totals: UsageTotals, prices: PriceTable, plan: Plan): CostEstimate {
  const models: ModelEstimate[] = []
  const unpriced: string[] = []
  let total = 0
  let anyPriced = false

  for (const [model, bucket] of Object.entries(totals.byModel)) {
    const found = priceFor(model, prices)
    const entry: ModelEstimate = {
      model,
      requests: bucket.requests,
      inputTokens: bucket.input,
      outputTokens: bucket.output,
      cacheReadTokens: bucket.cacheRead,
      cacheWriteTokens: bucket.cacheWrite,
      usd: null,
      priceKey: null,
    }

    if (found !== null) {
      entry.usd = costOf(
        { input: bucket.input, output: bucket.output, cacheRead: bucket.cacheRead, cacheWrite: bucket.cacheWrite },
        found.price,
      )
      entry.priceKey = found.key
      total += entry.usd
      anyPriced = true
    } else {
      unpriced.push(model)
    }

    models.push(entry)
  }

  models.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0) || b.outputTokens - a.outputTokens)

  const caveats: string[] = []
  let basis: CostEstimate['basis']

  if (!anyPriced) {
    basis = 'no-prices'
    caveats.push('No prices are configured, so no cost is shown. Token counts above are measured.')
  } else if (plan === 'subscription') {
    basis = 'subscription'
    caveats.push('Your plan is a subscription, so this is a list-price equivalent, not an amount billed.')
    caveats.push('On a subscription the binding constraint is the rate limit, not token cost.')
  } else {
    basis = 'list-price-estimate'
    caveats.push('An estimate at the prices you configured, not a billing figure.')
    if (plan === 'unknown') {
      caveats.push('NEXUS does not know how this account is billed, so treat the number as indicative only.')
    }
  }

  if (unpriced.length > 0) {
    caveats.push(`No price configured for: ${unpriced.join(', ')}. Those tokens are excluded from the total.`)
  }

  caveats.push('Excludes anything NEXUS cannot observe, including subagent requests it did not see.')

  return { models, totalUsd: anyPriced ? total : null, unpriced, basis, caveats }
}

// --- Tier comparison ------------------------------------------------------

export interface TierComparison {
  /** Requests NEXUS routed away from the session's own model. */
  routedRequests: number
  /** Measured tokens on those requests, as they actually ran. */
  actualTokens: number
  /**
   * Tokens the SAME requests would have used on the baseline model.
   *
   * Null unless a baseline price and the assumption below are both accepted.
   * This is a hypothetical, not a measurement.
   */
  counterfactualTokens: number | null
  /** The assumption the counterfactual rests on, always stated. */
  assumption: string
  /**
   * Deliberately token-shaped. There is no `savingsUsd` field, and there will
   * not be one: see the module header.
   */
  tokenDelta: number | null
  /** True when the comparison cannot be made honestly. */
  unavailable: boolean
  reason?: string
}

/**
 * Compare what ran against what would have run on one baseline model.
 *
 * The honest answer is usually "not available". A counterfactual needs the
 * token counts a model that was never called would have produced, and nothing
 * can measure that. What this reports is the *measured* token use of routed
 * requests, plus — only if the caller supplies the assumption explicitly —
 * the same count priced as though the baseline had emitted it.
 */
export function compareTiers(
  usage: readonly UsageRecord[],
  routedModels: ReadonlySet<string>,
  baselineModel: string,
  options: { assumeSameTokens: boolean },
): TierComparison {
  const routed = usage.filter((u) => routedModels.has(u.model))
  const actualTokens = routed.reduce((n, u) => n + u.input_tokens + u.output_tokens, 0)

  const assumption =
    'Assumes the baseline model would have produced exactly the same token counts. It would not: a different model writes a different answer, usually of a different length.'

  if (routed.length === 0) {
    return {
      routedRequests: 0,
      actualTokens: 0,
      counterfactualTokens: null,
      assumption,
      tokenDelta: null,
      unavailable: true,
      reason: 'No requests were routed away from the session model.',
    }
  }

  if (!options.assumeSameTokens) {
    return {
      routedRequests: routed.length,
      actualTokens,
      counterfactualTokens: null,
      assumption,
      tokenDelta: null,
      unavailable: true,
      reason: `${routed.length} request(s) ran on another model, using ${actualTokens} measured tokens. What they would have cost on ${baselineModel} is not measurable.`,
    }
  }

  // The caller has accepted the assumption; the delta is zero by construction
  // on tokens, so the only honest statement left is about the price per token.
  return {
    routedRequests: routed.length,
    actualTokens,
    counterfactualTokens: actualTokens,
    assumption,
    tokenDelta: 0,
    unavailable: false,
    reason: `Under the stated assumption the token count is identical; only the per-token price differs between ${baselineModel} and the model used.`,
  }
}

/**
 * Cache effectiveness: the share of prompt tokens served from cache.
 *
 * A measured ratio, not an estimate. Worth surfacing because a routing switch
 * forfeits the cache, which is the main hidden cost of moving models mid-turn.
 */
export function cacheHitRate(totals: UsageTotals): number | null {
  const cacheable = totals.input + totals.cacheRead + totals.cacheWrite
  if (cacheable === 0) return null
  return totals.cacheRead / cacheable
}

/** Format USD for display, or a dash when there is nothing to show. */
export function formatUsd(usd: number | null): string {
  if (usd === null) return '—'
  if (usd === 0) return '$0.00'
  if (usd < 0.01) return '<$0.01'
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`
}
