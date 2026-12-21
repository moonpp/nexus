/**
 * Normalises `$.ui.open`'s reply across Claude Code versions.
 *
 * A second divergence of the same kind as `$.model.complete` (see
 * `adapters/model.ts` and ENVIRONMENT.md §4):
 *
 *   - the declarations published for 2.1.277:  `open: (pane) => Promise<void>`
 *   - 2.1.296, generated for this build:       `Promise<UiOpenResult>`, documented
 *     as "`{ isPlaced: true }` once drawn (or retitled), else `{ isPlaced: false,
 *     reason }`"
 *
 * So the object shape is the current one. The normaliser stays for the same
 * reason as `model.complete`: an installed mod may run on an older build.
 *
 * The distinction matters for behaviour, not just typing. A pane a mod opens
 * without being asked is withheld below 144 terminal columns, and on a build
 * that reports it NEXUS should say so rather than leave the user looking at a
 * pane that never appeared. On a build that returns nothing there is nothing to
 * report, so the open is treated as successful — the optimistic reading is the
 * right one here, because the alternative is a spurious warning on every open.
 *
 * Pure, and takes the already-resolved value: `$` never reaches this file,
 * which is what keeps `claude plugin validate` happy with the hooks module.
 */

export interface PaneOpened {
  /** True when the pane is on screen, or when the build reports nothing. */
  isPlaced: boolean
  /** Why the pane is waiting, when the build says. */
  reason?: string
  /** Whether this build reports placement at all. */
  reported: boolean
}

export function normalisePaneOpen(raw: unknown): PaneOpened {
  // A build that resolves with nothing: assume the pane was placed.
  if (raw === undefined || raw === null) return { isPlaced: true, reported: false }

  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    const placed = record['isPlaced']
    const reason = record['reason']

    if (typeof placed === 'boolean') {
      const result: PaneOpened = { isPlaced: placed, reported: true }
      if (!placed && typeof reason === 'string' && reason.length > 0) result.reason = reason
      return result
    }
  }

  // An unrecognised shape is not evidence of failure.
  return { isPlaced: true, reported: false }
}
