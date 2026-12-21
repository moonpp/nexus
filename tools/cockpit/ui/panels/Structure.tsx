/**
 * Structure: the session's shape, grouped by recorded turn.
 *
 * ## The problem this answers
 *
 * At 3,000–5,000 events the canvas names two nodes and draws the rest as a
 * mass. You can find a known event through Activity and the graph will show
 * you where it sits — but nothing conveys the session's *shape*: how many
 * turns, how big they were, what ran in them, where relationships cross
 * between them.
 *
 * ## Why this is a list and not a picture
 *
 * The canvas cannot label a crowded graph; that is the whole finding. A view
 * whose purpose is to name the parts therefore should not be drawn in the one
 * medium that has been measured as unable to name them. As text it is legible
 * at any size, keyboard-navigable without extra work, and reaches a screen
 * reader.
 *
 * ## It is derived, and says so
 *
 * Every number here is counted from recorded events and recorded
 * relationships. A group is not a thing the journal recorded; it is a tally of
 * the events that carried a given `turnId`. A link between two groups is not a
 * relationship; it is a count of the relationships that cross between them.
 * The heading says so, each link says so, observed and inferred are never
 * added together, and every link opens to the individual relationships with
 * the basis each one recorded.
 */

import { useMemo, useState } from 'react'

import { EDGE_KIND_LABEL, styleFor } from '../theme.ts'
import { count } from '../plural.ts'
import { edgesOfLink, turnOverview, type OverviewLink } from '../graph/overview.ts'
import type { GraphPayload } from '../types.ts'

export interface StructureProps {
  graph: GraphPayload | null
  loading: boolean
  error: string | null
  /** The turn currently drilled into, if any. */
  turnFocus: string | null
  /** Narrow the graph and Activity to one turn's events. */
  onDrillIn: (turnId: string) => void
  onClearFocus: () => void
  /** Select one event, which the graph and Activity both follow. */
  onSelect: (id: string) => void
}

export function Structure({
  graph,
  loading,
  error,
  turnFocus,
  onDrillIn,
  onClearFocus,
  onSelect,
}: StructureProps): JSX.Element {
  const overview = useMemo(() => (graph === null ? null : turnOverview(graph)), [graph])
  const [openLink, setOpenLink] = useState<string | null>(null)

  if (error !== null) {
    return (
      <div className="panel">
        <div className="note bad" role="alert">
          <strong>The structure could not be read.</strong>
          <p className="fine">{error}</p>
        </div>
      </div>
    )
  }
  if (loading || graph === null || overview === null) {
    return (
      <div className="panel">
        <div className="act-skeleton" aria-busy="true">
          <p className="fine">Reading the journal…</p>
          {[0, 1, 2].map((i) => <div className="act-ghost" key={i} />)}
        </div>
      </div>
    )
  }
  if (overview.groups.length === 0) {
    return (
      <div className="panel">
        <p className="fine">
          <strong>This session recorded no turns</strong>, so there is no structure to summarise.
        </p>
      </div>
    )
  }

  const biggest = Math.max(...overview.groups.map((g) => g.events), 1)
  const totalEvents = overview.groups.reduce((n, g) => n + g.events, 0)
  const crossing = overview.links.reduce((n, l) => n + l.observed + l.inferred, 0)
  const linkBefore = new Map<string, OverviewLink[]>()
  for (const link of overview.links) {
    const list = linkBefore.get(link.toTurnId)
    if (list === undefined) linkBefore.set(link.toTurnId, [link])
    else list.push(link)
  }

  return (
    <div className="panel">
      <div className="note st-derived" role="note">
        <strong>Derived view.</strong> Groups and the links between them are
        counted from the journal — they are not themselves recorded. A group is
        the events that carried one <span className="mono">turnId</span>; a link
        is a tally of relationships crossing between two turns. Observed and
        inferred are counted separately and never combined.
      </div>

      <p className="fine act-summary">
        {count(overview.groups.length, 'turn')} · {count(totalEvents, 'event')} ·{' '}
        {count(crossing, 'relationship')} crossing between turns
        {overview.unattributed > 0 && <> · {overview.unattributed} attributed to no turn</>}
        {overview.danglingEdges > 0 && (
          <> · <span className="act-filtered-note">{overview.danglingEdges} dangling</span></>
        )}
      </p>

      {turnFocus !== null && (
        <div className="note" role="status">
          <strong>Showing one turn.</strong> The graph and Activity are narrowed
          to this turn's events; everything else is set back, not removed.
          <button type="button" className="quiet sm" onClick={onClearFocus}>
            Show the whole session
          </button>
        </div>
      )}

      <ol className="st-list">
        {overview.groups.map((group) => {
          const incoming = linkBefore.get(group.turnId) ?? []
          const focused = turnFocus === group.turnId
          return (
            <li key={group.turnId}>
              {group.missingBefore.length > 0 && (
                /*
                 * Said, not implied. Headings that jump from Turn 6 to Turn 8
                 * leave the reader to notice the hole; Activity names it, and
                 * so does this.
                 */
                <p className="act-missing-turn" role="note">
                  {group.missingBefore.length === 1
                    ? `Turn ${group.missingBefore[0]! + 1} is not in this record`
                    : `Turns ${group.missingBefore[0]! + 1}–${group.missingBefore[group.missingBefore.length - 1]! + 1} are not in this record`}
                </p>
              )}
              {incoming.map((link) => (
                <LinkRow
                  key={`${link.fromTurnId}->${link.toTurnId}`}
                  link={link}
                  graph={graph}
                  groups={overview.groups}
                  open={openLink === `${link.fromTurnId}->${link.toTurnId}`}
                  onToggle={() =>
                    setOpenLink((cur) =>
                      cur === `${link.fromTurnId}->${link.toTurnId}`
                        ? null
                        : `${link.fromTurnId}->${link.toTurnId}`,
                    )
                  }
                  onSelect={onSelect}
                />
              ))}

              <div className={`st-group${focused ? ' is-focused' : ''}`}>
                <div className="st-head">
                  <span className="st-name">Turn {group.index + 1}</span>
                  <span className="st-count mono">{count(group.events, 'event')}</span>
                  <button
                    type="button"
                    className="quiet sm st-drill"
                    aria-pressed={focused}
                    onClick={() => (focused ? onClearFocus() : onDrillIn(group.turnId))}
                  >
                    {focused ? 'showing this turn' : 'show these events'}
                  </button>
                </div>

                {/* size, as a share of the largest turn — a count, drawn */}
                <div
                  className="st-bar"
                  role="img"
                  aria-label={`${group.events} events, the largest turn has ${biggest}`}
                >
                  <span style={{ width: `${Math.round((group.events / biggest) * 100)}%` }} />
                </div>

                <div className="st-kinds">
                  {group.kinds.map(({ kind, count: n }) => (
                    <span className="st-kind" key={kind}>
                      <i className="dot" style={{ background: styleFor(kind).colour }} />
                      {styleFor(kind).label} {n}
                    </span>
                  ))}
                </div>

                <p className="fine st-internal">
                  within this turn:{' '}
                  <span className="prov observed">{group.internalObserved} observed</span>
                  {' · '}
                  <span className="prov inferred">{group.internalInferred} inferred</span>
                </p>
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function LinkRow({
  link,
  graph,
  groups,
  open,
  onToggle,
  onSelect,
}: {
  link: OverviewLink
  graph: GraphPayload
  groups: { turnId: string; index: number }[]
  open: boolean
  onToggle: () => void
  onSelect: (id: string) => void
}): JSX.Element {
  const label = (turnId: string) => {
    const g = groups.find((x) => x.turnId === turnId)
    return g === undefined ? turnId : `Turn ${g.index + 1}`
  }
  const total = link.observed + link.inferred
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

  return (
    <div className="st-link">
      <button type="button" className="st-link-head" aria-expanded={open} onClick={onToggle}>
        <span className="st-link-rule" aria-hidden="true" />
        <span className="fine">
          {label(link.fromTurnId)} → {label(link.toTurnId)}
          {!link.adjacent && <span className="st-skip"> (not neighbours)</span>}
          {' — '}
          {/*
            Never "N relationships between these turns" as though the link were
            one: it stands for N of them, and the two provenances are reported
            apart.
          */}
          summarises {count(total, 'recorded relationship')}:{' '}
          <span className="prov observed">{link.observed} observed</span>
          {' · '}
          <span className="prov inferred">{link.inferred} inferred</span>
        </span>
      </button>

      {open && (
        <ul className="st-link-detail">
          {edgesOfLink(graph, link).map((e) => {
            const from = nodeById.get(e.from)
            const to = nodeById.get(e.to)
            return (
              <li key={e.id} className={`act-rel${e.provenance === 'inferred' ? ' inferred' : ''}`}>
                <span className={`prov ${e.provenance}`}>{e.provenance}</span>
                <span className="act-rel-kind">{EDGE_KIND_LABEL[e.kind] ?? e.kind}</span>
                <button type="button" className="quiet sm mono act-rel-to" onClick={() => onSelect(e.from)}>
                  {from?.label.slice(0, 28) ?? e.from}
                </button>
                <span className="fine muted">→</span>
                <button type="button" className="quiet sm mono act-rel-to" onClick={() => onSelect(e.to)}>
                  {to?.label.slice(0, 28) ?? e.to}
                </button>
                {e.provenance === 'inferred' && (
                  <p className="basis">
                    <b>basis</b>{' '}
                    {e.basis.trim() === '' ? '(none recorded — not to be trusted)' : e.basis}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
