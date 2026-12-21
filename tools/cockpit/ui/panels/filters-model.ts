/**
 * What a filter is, and what happens to it when the session changes.
 *
 * Split out of `Panels.tsx` so the reconciliation rule below can be tested.
 * The panel still re-exports these, so nothing else had to move.
 */

import type { SessionDetail } from '../types.ts'

export interface Filters {
  kinds: Set<string>
  provenance: 'all' | 'observed' | 'inferred'
  model: string
  query: string
}

export const NO_FILTERS: Filters = { kinds: new Set(), provenance: 'all', model: '', query: '' }

export function isFiltered(f: Filters): boolean {
  return f.kinds.size > 0 || f.query.trim() !== '' || f.model !== '' || f.provenance !== 'all'
}

/**
 * Carry the filter across a session switch, minus anything the new session
 * cannot satisfy.
 *
 * Most of a filter is a question about the record — "only tool events",
 * "inferred only", "matching 'write'" — and those questions stay meaningful
 * in any session, so they are kept. The model term is different: it is picked
 * from a list of the models *that session* used. Carried into a session that
 * never used that model it matches no turn at all, which empties the view and
 * reads as "this session is empty" rather than "your filter excludes it".
 *
 * So the model term is dropped when the new session cannot satisfy it, and
 * the caller is told, because a filter that changes itself silently is its own
 * kind of lie.
 */
export function reconcileFilters(
  filters: Filters,
  detail: SessionDetail | null,
): { filters: Filters; droppedModel: string | null } {
  if (filters.model === '') return { filters, droppedModel: null }
  const available = new Set(
    (detail?.models ?? []).map((m) => m.actual ?? m.engineResolved).filter((m): m is string => m !== null),
  )
  if (available.has(filters.model)) return { filters, droppedModel: null }
  return { filters: { ...filters, model: '' }, droppedModel: filters.model }
}
