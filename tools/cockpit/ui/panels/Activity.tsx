/**
 * Activity: the session read in the order it was recorded.
 *
 * ## Why this is built from the graph payload, not from `latestEvents`
 *
 * `SessionDetail.latestEvents` is a capped, newest-first digest. It is useful
 * for a glance and useless as a history: it truncates, and it reverses the one
 * property that matters most here. The graph payload carries `turns`, and each
 * `TurnSlice` lists the node ids **that turn recorded, in the order it
 * recorded them**. Reading the turns in index order and each turn's `nodeIds`
 * in array order reproduces the session exactly as the journal wrote it, with
 * nothing dropped and nothing re-sorted.
 *
 * ## Four states that must never look alike
 *
 * This view's real work is refusing to flatten different kinds of absence:
 *
 * - **Withheld** — the session ran with content recording off. What happened
 *   is known; what was said was deliberately not written down.
 * - **Missing** — a segment existed and could not be read. That is a hole in
 *   the record, and it is shown in place as a hole, not skipped silently.
 * - **Empty** — the session genuinely recorded no events.
 * - **Filtered / out of the replay window** — present and recorded, but
 *   outside what you are currently looking at. Never removed, only set back,
 *   so the shape of the record survives the filter.
 *
 * ## Provenance stays with its relationship
 *
 * A row never carries a session-level provenance badge. Expanding a row lists
 * each recorded relationship individually, and an inferred one shows the basis
 * the session recorded for that specific claim — or says it has none, which
 * makes it untrustworthy rather than invisible.
 */

import { memo, useCallback, useEffect, useMemo, useRef } from 'react'

import { EDGE_KIND_LABEL, styleFor } from '../theme.ts'
import { count } from '../plural.ts'
import {
  WITHHELD,
  absenceOf,
  activityGroups,
  edgeIndex,
  missingTurnsBefore,
  replayStopLabel,
  type ActivityGroup,
} from './activity-model.ts'
import type { GraphEdge, GraphNode, GraphPayload, SessionDetail } from '../types.ts'

/** Shared, so "no relationships" is the same value every render. */
const NO_EDGES: GraphEdge[] = []
/** Likewise for "no turns missing before this one". */
const NO_GAP: number[] = []

function clock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toLocaleTimeString()
}

export interface ActivityProps {
  graph: GraphPayload | null
  detail: SessionDetail | null
  /** True while the session is being read. */
  loading: boolean
  error: string | null
  selectedId: string | null
  onSelect: (id: string) => void
  /** Ids surviving the filter, or null when nothing is filtered. */
  visible: Set<string> | null
  /** Ids inside the current replay window, or null for the whole session. */
  inWindow: Set<string> | null
  turnAt: number
  onSeek: (at: number) => void
  /** Offered when a filter is hiding everything. */
  onClearFilters?: () => void
  /** Show the selected event's node on the graph, keeping the selection. */
  onShowInGraph: () => void
}

export function Activity({
  graph,
  detail,
  loading,
  error,
  selectedId,
  onSelect,
  visible,
  inWindow,
  turnAt,
  onSeek,
  onShowInGraph,
  onClearFilters,
}: ActivityProps): JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null)

  /* --- the record, in recording order ---------------------------------- */
  const groups = useMemo<ActivityGroup[]>(
    () => (graph === null ? [] : activityGroups(graph)),
    [graph],
  )

  const edgesByNode = useMemo(() => edgeIndex(graph?.edges ?? []), [graph])
  const gaps = useMemo(() => missingTurnsBefore(groups), [groups])

  const nodeById = useMemo(
    () => new Map((graph?.nodes ?? []).map((n) => [n.id, n])),
    [graph],
  )

  /* --- keep the canvas and the list pointing at the same thing ---------- */
  useEffect(() => {
    if (selectedId === null || listRef.current === null) return
    const row = listRef.current.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(selectedId)}"]`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [selectedId])

  /* --- roving arrow keys over the rows ---------------------------------- */
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const root = listRef.current
    if (root === null) return
    const rows = [...root.querySelectorAll<HTMLButtonElement>('button[data-node-id]')]
    if (rows.length === 0) return
    const here = rows.indexOf(document.activeElement as HTMLButtonElement)
    let next = here
    if (event.key === 'ArrowDown') next = here < 0 ? 0 : Math.min(rows.length - 1, here + 1)
    else if (event.key === 'ArrowUp') next = here < 0 ? rows.length - 1 : Math.max(0, here - 1)
    else if (event.key === 'Home') next = 0
    else next = rows.length - 1
    event.preventDefault()
    rows[next]?.focus()
  }, [])

  // --- states that are not the list ------------------------------------

  if (error !== null) {
    return (
      <div className="panel">
        <div className="note bad" role="alert">
          <strong>The activity record could not be read.</strong>
          <p className="fine">{error}</p>
          <p className="fine">
            Nothing is shown rather than a partial history that would look complete.
          </p>
        </div>
      </div>
    )
  }

  if (loading || graph === null) {
    return (
      <div className="panel">
        <div className="act-skeleton" aria-busy="true" aria-live="polite">
          <p className="fine">Reading the journal…</p>
          {[0, 1, 2, 3].map((i) => (
            <div className="act-ghost" key={i} />
          ))}
        </div>
      </div>
    )
  }

  const total = graph.nodes.length

  if (total === 0) {
    return (
      <div className="panel">
        <p className="fine">
          <strong>No events were recorded in this session.</strong>
        </p>
        <p className="fine">
          This is an empty record, not a withheld one: the journal holds{' '}
          {count(graph.turns.length, 'turn')} and no event in any of them.
        </p>
        {graph.rejected.length > 0 && <Rejected rejected={graph.rejected} />}
      </div>
    )
  }

  const metadataOnly = detail?.capture?.storeContent === false
  const shownCount = visible === null ? total : graph.nodes.filter((n) => visible.has(n.id)).length
  const allFilteredOut = visible !== null && shownCount === 0 && total > 0

  return (
    <div className="panel">
      {metadataOnly && (
        <div className="note">
          This session recorded <strong>metadata only</strong>. Every event below happened; the
          text of what was said was deliberately not written to the journal.
        </div>
      )}

      {allFilteredOut && (
        /*
         * Every event is set back at once. Without saying so the panel reads
         * as an empty session, which is a different and much worse claim.
         */
        <div className="note" role="status">
          <strong>Your filter excludes every event in this session.</strong>
          <p className="fine">
            The record still holds {count(total, 'event')}. Clear or widen the filter to see them.
          </p>
          {onClearFilters !== undefined && (
            <button type="button" className="quiet sm" onClick={onClearFilters}>
              Clear filters
            </button>
          )}
        </div>
      )}

      <p className="fine act-summary">
        {count(total, 'event')} in {count(graph.turns.length, 'turn')}, in recording order
        {visible !== null && shownCount !== total && (
          <>
            {' · '}
            <span className="act-filtered-note">
              {total - shownCount} set back by the filter
            </span>
          </>
        )}
        {turnAt >= 0 && (
          <>
            {' · '}
            <span className="act-window-note">
              replay stopped at turn {replayStopLabel(graph.turns, turnAt) ?? turnAt + 1}
            </span>
          </>
        )}
      </p>

      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div className="activity" ref={listRef} onKeyDown={onKeyDown}>
        {groups.map((group) => (
          <TurnGroup
            key={group.key}
            group={group}
            missingBefore={gaps.get(group.key) ?? NO_GAP}
            /*
             * Only the group that actually holds the selection is told about
             * it. Passing the raw id to all of them would change a prop on
             * every group each time the selection moved, and the memo below
             * would never hold.
             */
            selectedId={selectedInGroup(group, selectedId)}
            onSelect={onSelect}
            onShowInGraph={onShowInGraph}
            visible={visible}
            inWindow={inWindow}
            turnAt={turnAt}
            onSeek={onSeek}
            edgesByNode={edgesByNode}
            nodeById={nodeById}
          />
        ))}
      </div>

      {graph.rejected.length > 0 && <Rejected rejected={graph.rejected} />}
    </div>
  )
}

/**
 * The selection, but only for the group that contains it.
 *
 * Measured on a 5,000-event session: selecting an event cost a median 118.7ms
 * because `Activity` re-rendered, re-creating all 5,000 row elements even
 * though memoised rows kept the DOM still. Narrowing this prop means a
 * selection re-renders the group losing it and the group gaining it, and
 * leaves the other forty-eight alone.
 */
function selectedInGroup(group: ActivityGroup, selectedId: string | null): string | null {
  if (selectedId === null) return null
  for (const item of group.items) if (item.id === selectedId) return selectedId
  return null
}

/** Segments that exist on disk and could not be read: holes, not absences. */
function Rejected({ rejected }: { rejected: { name: string; reason: string }[] }): JSX.Element {
  return (
    <div className="act-gap" role="note">
      <h3 className="label">
        {count(rejected.length, 'unreadable segment')} — a hole in the record
      </h3>
      <p className="fine">
        These were written but could not be parsed, so the events they held are{' '}
        <strong>missing</strong>, not withheld. The history above is incomplete by exactly this
        much.
      </p>
      <ul className="act-gap-list">
        {rejected.map((r) => (
          <li key={r.name}>
            <span className="mono fine">{r.name}</span>
            <span className="fine muted"> — {r.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

interface TurnGroupProps {
  group: ActivityGroup
  /** Recorded turn indices absent immediately before this group. */
  missingBefore: number[]
  selectedId: string | null
  onSelect: (id: string) => void
  onShowInGraph: () => void
  visible: Set<string> | null
  inWindow: Set<string> | null
  turnAt: number
  onSeek: (at: number) => void
  edgesByNode: Map<string, GraphEdge[]>
  nodeById: Map<string, GraphNode>
}

const TurnGroup = memo(function TurnGroup({
  group,
  missingBefore,
  selectedId,
  onSelect,
  onShowInGraph,
  visible,
  inWindow,
  turnAt,
  onSeek,
  edgesByNode,
  nodeById,
}: TurnGroupProps): JSX.Element {
  const shown = visible === null ? group.items : group.items.filter((n) => visible.has(n.id))
  const setBack = group.items.length - shown.length
  /*
   * `index` names the turn; `pos` addresses it. Seeking and the past/ahead
   * comparison both belong to the scrubber, so both use `pos`.
   */
  const index = group.turn?.index ?? -1
  const pos = group.pos
  const past = turnAt >= 0 && pos >= 0 && pos <= turnAt
  const ahead = turnAt >= 0 && pos >= 0 && pos > turnAt

  return (
    <section className={`act-turn${ahead ? ' is-ahead' : ''}${past ? ' is-past' : ''}`}>
      {missingBefore.length > 0 && (
        /*
         * A turn the journal numbered but this record does not hold. Shown in
         * position, because a hole in the middle of a history is information.
         */
        <p className="act-missing-turn" role="note">
          {missingBefore.length === 1
            ? `Turn ${missingBefore[0]! + 1} is not in this record`
            : `Turns ${missingBefore[0]! + 1}–${missingBefore[missingBefore.length - 1]! + 1} are not in this record`}
        </p>
      )}
      <header className="act-turn-head">
        {group.turn === null ? (
          <span className="act-turn-name">Not attributed to a turn</span>
        ) : (
          <>
            <span className="act-turn-name">Turn {index + 1}</span>
            <span className="act-turn-at fine mono">{clock(group.turn.at)}</span>
            <button
              type="button"
              className="quiet sm act-seek"
              onClick={() => onSeek(pos)}
              aria-label={`Replay up to turn ${index + 1}`}
              aria-pressed={turnAt === pos}
            >
              {turnAt === pos ? 'replaying here' : 'replay to here'}
            </button>
          </>
        )}
      </header>

      {shown.length === 0 && group.items.length > 0 ? (
        <p className="act-setback fine">
          {count(group.items.length, 'event')} in this turn set back by the filter
        </p>
      ) : (
        <ul className="act-rows">
          {shown.map((node) => (
            <Row
              key={node.id}
              node={node}
              selected={node.id === selectedId}
              onSelect={onSelect}
              onShowInGraph={onShowInGraph}
              outOfWindow={inWindow !== null && !inWindow.has(node.id)}
              edges={edgesByNode.get(node.id) ?? NO_EDGES}
              nodeById={nodeById}
            />
          ))}
        </ul>
      )}

      {shown.length > 0 && setBack > 0 && (
        <p className="act-setback fine">{setBack} more set back by the filter</p>
      )}
    </section>
  )
})

interface RowProps {
  node: GraphNode
  selected: boolean
  onSelect: (id: string) => void
  onShowInGraph: () => void
  outOfWindow: boolean
  edges: GraphEdge[]
  nodeById: Map<string, GraphNode>
}

/**
 * Rows are memoised.
 *
 * Measured on a 900-event fixture: selecting a row re-rendered all 900 of
 * them, costing a median 43ms and up to 85ms before the selection appeared.
 * Only two rows ever change on a selection — the one leaving it and the one
 * taking it — so every prop here is kept referentially stable by the caller
 * and the rest of the list stops re-rendering.
 */
const Row = memo(function Row({
  node,
  selected,
  onSelect,
  onShowInGraph,
  outOfWindow,
  edges,
  nodeById,
}: RowProps): JSX.Element {
  const style = styleFor(node.kind)
  const absence = absenceOf(node)
  const withheld = absence === 'withheld'
  const unlabelled = absence === 'unlabelled'
  const inferred = edges.filter((e) => e.provenance === 'inferred')

  return (
    <li className={`act-row${selected ? ' is-selected' : ''}${outOfWindow ? ' is-outside' : ''}`}>
      <button
        type="button"
        data-node-id={node.id}
        className="act-hit"
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(node.id)}
      >
        <span className="act-badge" style={{ color: style.rim, borderColor: style.rim }}>
          <span className="dot" style={{ background: style.colour }} />
          {style.label}
        </span>
        <span className="act-label">
          {unlabelled ? (
            <span className="muted">(no label recorded)</span>
          ) : withheld ? (
            <>
              {node.label.replace(WITHHELD, '').trim()}{' '}
              <span className="act-withheld" title="Recorded as metadata only">
                withheld
              </span>
            </>
          ) : (
            node.label
          )}
        </span>
        <span className="act-at mono fine">{clock(node.at)}</span>
      </button>

      {outOfWindow && (
        <p className="act-outside-note fine">
          recorded later than the current replay stop — still part of the record
        </p>
      )}

      {selected && (
        <div className="act-detail">
          {edges.length === 0 ? (
            <p className="fine">No relationship to this event was recorded.</p>
          ) : (
            <ul className="act-rels">
              {edges.map((edge) => {
                const outgoing = edge.from === node.id
                const otherId = outgoing ? edge.to : edge.from
                const other = nodeById.get(otherId)
                const isInferred = edge.provenance === 'inferred'
                return (
                  <li key={edge.id} className={`act-rel${isInferred ? ' inferred' : ''}`}>
                    <span className={`prov ${edge.provenance}`}>{edge.provenance}</span>
                    <span className="act-rel-kind">
                      {outgoing ? '→' : '←'} {EDGE_KIND_LABEL[edge.kind] ?? edge.kind}
                    </span>
                    {other === undefined ? (
                      <span className="mono muted fine">{otherId} — not in the journal</span>
                    ) : (
                      <button
                        type="button"
                        className="quiet sm mono act-rel-to"
                        onClick={() => onSelect(other.id)}
                      >
                        {other.label.length > 30 ? `…${other.label.slice(-29)}` : other.label}
                      </button>
                    )}
                    {isInferred && (
                      <p className="basis">
                        <b>basis</b>{' '}
                        {edge.basis.trim() === ''
                          ? '(none recorded — not to be trusted)'
                          : edge.basis}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          <div className="act-actions">
            <button type="button" className="quiet sm" onClick={onShowInGraph}>
              Show in graph
            </button>
            <span className="fine muted">
              {count(edges.length, 'relationship')}
              {inferred.length > 0 && `, ${inferred.length} inferred`}
            </span>
          </div>
        </div>
      )}
    </li>
  )
})
