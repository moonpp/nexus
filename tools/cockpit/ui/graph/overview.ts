/**
 * A derived structural overview of a session, grouped by recorded turn.
 *
 * ## Why turns, and not something cleverer
 *
 * Measured on the 5,000-event fixture before choosing:
 *
 * | grouping | groups | edges inside a group | distinct links between groups |
 * | :- | -: | -: | -: |
 * | recorded turn | 50 | **95.3%** | 49, every one joining adjacent turns |
 * | node kind | 6 | 13.1% | 15 |
 *
 * Turns are genuine clusters — almost every relationship lives inside one —
 * and what crosses between them is a sparse chain. Kinds are not clusters at
 * all: 13% intra means a kind is spread through the whole session, so drawing
 * kinds as groups would invent a structure the record does not have.
 *
 * Clustering was not invented either. The turn is a field the journal wrote
 * on every event; this module only counts.
 *
 * ## What this is, and what it is not
 *
 * Every value here is **derived**. A group is a count of recorded events, and
 * a link is a count of recorded relationships — never a relationship in its
 * own right. The UI has to say so, and the counts keep `observed` and
 * `inferred` apart so an aggregate can never launder one into the other.
 * `edgeIds` is carried so a reader can always get back to the individual
 * relationships and their recorded basis.
 */

import type { GraphEdge, GraphPayload } from '../types.ts'

export interface OverviewGroup {
  /** The turn this group summarises. Recorded, not assigned here. */
  turnId: string
  /** The turn index the journal recorded. */
  index: number
  /** Position in `graph.turns`, which is what the replay scrubber addresses. */
  pos: number
  at: number
  /** Events recorded in this turn and present in the payload. */
  events: number
  /** Event counts by kind, biggest first. */
  kinds: { kind: string; count: number }[]
  /** Relationships wholly inside this turn. */
  internalObserved: number
  internalInferred: number
  /**
   * Recorded turn indices absent immediately before this group.
   *
   * Activity states its holes rather than leaving a reader to notice that
   * the headings jump. A summary that skipped silently from Turn 6 to Turn 8
   * would be the one place in the product where an absence is implied instead
   * of said.
   */
  missingBefore: number[]
}

export interface OverviewLink {
  fromTurnId: string
  toTurnId: string
  /** How many recorded relationships this link stands for. */
  observed: number
  inferred: number
  /** The relationships themselves, so the detail is never out of reach. */
  edgeIds: string[]
  /** True when the two turns are neighbours in the record. */
  adjacent: boolean
}

export interface Overview {
  groups: OverviewGroup[]
  links: OverviewLink[]
  /** Events belonging to no turn — shown, never silently dropped. */
  unattributed: number
  /** Relationships touching an event the payload does not hold. */
  danglingEdges: number
}

/**
 * Summarise a session by its recorded turns.
 *
 * Groups come out in recording order. An edge whose endpoints sit in the same
 * turn counts as internal to that turn; one that crosses becomes a link, with
 * its provenance kept separate on both sides.
 */
export function turnOverview(graph: GraphPayload): Overview {
  const turnOf = new Map<string, string>()
  const groups: OverviewGroup[] = []
  const byTurn = new Map<string, OverviewGroup>()
  const kindCounts = new Map<string, Map<string, number>>()
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]))

  graph.turns.forEach((turn, pos) => {
    const group: OverviewGroup = {
      turnId: turn.turnId,
      index: turn.index,
      pos,
      at: turn.at,
      events: 0,
      kinds: [],
      internalObserved: 0,
      internalInferred: 0,
      missingBefore: [],
    }
    const kinds = new Map<string, number>()
    for (const id of turn.nodeIds) {
      const node = nodeById.get(id)
      if (node === undefined) continue
      turnOf.set(id, turn.turnId)
      group.events += 1
      kinds.set(node.kind, (kinds.get(node.kind) ?? 0) + 1)
    }
    kindCounts.set(turn.turnId, kinds)
    groups.push(group)
    byTurn.set(turn.turnId, group)
  })

  // holes, by the same rule Activity uses: the recorded index, not the position
  let expected = 0
  for (const group of groups) {
    if (group.index > expected) {
      for (let i = expected; i < group.index; i += 1) group.missingBefore.push(i)
    }
    expected = Math.max(expected, group.index + 1)
  }

  for (const group of groups) {
    const kinds = kindCounts.get(group.turnId) ?? new Map<string, number>()
    group.kinds = [...kinds.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
  }

  const linkKey = (a: string, b: string) => JSON.stringify([a, b])
  const links = new Map<string, OverviewLink>()
  const posOf = new Map(groups.map((g) => [g.turnId, g.pos]))

  for (const edge of graph.edges) {
    const a = turnOf.get(edge.from)
    const b = turnOf.get(edge.to)
    if (a === undefined || b === undefined) continue

    if (a === b) {
      const group = byTurn.get(a)
      if (group === undefined) continue
      if (edge.provenance === 'inferred') group.internalInferred += 1
      else group.internalObserved += 1
      continue
    }

    // one link per unordered pair, so A→B and B→A are the same relationship
    const [from, to] = posOf.get(a)! <= posOf.get(b)! ? [a, b] : [b, a]
    const key = linkKey(from, to)
    let link = links.get(key)
    if (link === undefined) {
      link = {
        fromTurnId: from,
        toTurnId: to,
        observed: 0,
        inferred: 0,
        edgeIds: [],
        adjacent: Math.abs(posOf.get(from)! - posOf.get(to)!) === 1,
      }
      links.set(key, link)
    }
    if (edge.provenance === 'inferred') link.inferred += 1
    else link.observed += 1
    link.edgeIds.push(edge.id)
  }

  const attributed = turnOf.size
  return {
    groups,
    links: [...links.values()].sort(
      (x, y) => posOf.get(x.fromTurnId)! - posOf.get(y.fromTurnId)! || posOf.get(x.toTurnId)! - posOf.get(y.toTurnId)!,
    ),
    unattributed: graph.nodes.length - attributed,
    danglingEdges: graph.danglingEdges.length,
  }
}

/** The ids of every event in one group, for drilling in. */
export function eventsInTurn(graph: GraphPayload, turnId: string): Set<string> {
  const turn = graph.turns.find((t) => t.turnId === turnId)
  if (turn === undefined) return new Set()
  const held = new Set(graph.nodes.map((n) => n.id))
  return new Set(turn.nodeIds.filter((id) => held.has(id)))
}

/** The recorded relationships an aggregate link stands for. */
export function edgesOfLink(graph: GraphPayload, link: OverviewLink): GraphEdge[] {
  const wanted = new Set(link.edgeIds)
  return graph.edges.filter((e) => wanted.has(e.id))
}
