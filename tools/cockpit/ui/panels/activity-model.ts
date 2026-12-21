/**
 * The Activity view's logic, with no JSX attached.
 *
 * It lives apart from `Activity.tsx` for one reason: the guarantees that
 * matter here — recording order is preserved, nothing recorded is dropped,
 * and the kinds of absence stay distinguishable — are exactly the sort of
 * thing that silently stops being true. The test runner strips types but does
 * not transform JSX, so a rule inside a component can only be checked by
 * looking at it. Here it can be checked by running it.
 */

import type { GraphEdge, GraphNode, GraphPayload, TurnSlice } from '../types.ts'

/** The journal's marker for "this ran, and its text was not stored". */
export const WITHHELD = '(content not stored)'

export interface ActivityGroup {
  key: string
  /** Null for events the turns never claimed — the session node, typically. */
  turn: TurnSlice | null
  /**
   * This group's position in `graph.turns`, or -1 when it has no turn.
   *
   * Not the same number as `turn.index`. `index` is what the journal recorded,
   * so it skips over turns whose segments are missing; the position is where
   * the turn sits in the array the replay scrubber walks. Replay is driven by
   * position — the scrubber steps `at + 1` and cannot step over a hole — while
   * every turn *label* uses the recorded index. Confusing the two puts the
   * replay window out by one whole turn for each missing segment.
   */
  pos: number
  items: GraphNode[]
}

/**
 * The session as a list, in the order the journal wrote it.
 *
 * Turns are read in index order and each turn's `nodeIds` in array order,
 * which is the recording order. Nothing is sorted by time: a timestamp is
 * what the record *says*, while the array order is what the record *is*, and
 * where they disagree the order wins.
 *
 * Events no turn claimed are not discarded — dropping recorded data because
 * it lacks a turn would make the view edit the record. They lead the list,
 * since that is where the session node belongs.
 */
export function activityGroups(graph: GraphPayload): ActivityGroup[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const claimed = new Set<string>()
  const out: ActivityGroup[] = []

  for (const turn of graph.turns) {
    const items: GraphNode[] = []
    for (const id of turn.nodeIds) {
      const node = byId.get(id)
      if (node === undefined) continue
      claimed.add(id)
      items.push(node)
    }
    out.push({ key: `turn:${turn.turnId}`, turn, pos: out.length, items })
  }

  const loose = graph.nodes
    .filter((n) => !claimed.has(n.id))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  if (loose.length > 0) out.unshift({ key: 'loose', turn: null, pos: -1, items: loose })

  return out
}

/**
 * Why there is nothing to read here.
 *
 * `withheld` and `unlabelled` are different facts about the record and must
 * never be rendered the same way: one says the session chose not to store the
 * text, the other says the journal has no label for an event it did store.
 */
export type Absence = 'present' | 'withheld' | 'unlabelled'

export function absenceOf(node: GraphNode): Absence {
  if (node.label.includes(WITHHELD)) return 'withheld'
  if (node.label.trim() === '') return 'unlabelled'
  return 'present'
}

/** Every edge touching each node, so a row can show its own provenance. */
export function edgeIndex(edges: GraphEdge[]): Map<string, GraphEdge[]> {
  const map = new Map<string, GraphEdge[]>()
  for (const edge of edges) {
    for (const id of [edge.from, edge.to]) {
      const list = map.get(id)
      if (list === undefined) map.set(id, [edge])
      else list.push(edge)
    }
  }
  return map
}

/**
 * How a row stands relative to the filter and the replay stop.
 *
 * Both are *set back*, never removed. A filtered record that silently drops
 * rows stops being a record of anything.
 */
export function standingOf(
  node: GraphNode,
  visible: Set<string> | null,
  inWindow: Set<string> | null,
): { filteredOut: boolean; outOfWindow: boolean } {
  return {
    filteredOut: visible !== null && !visible.has(node.id),
    outOfWindow: inWindow !== null && !inWindow.has(node.id),
  }
}

/**
 * Turns the record skips over.
 *
 * `TurnSlice.index` is the index the journal *recorded*, not this list's
 * position. So a record whose first turn is index 1 is missing turn 0, and a
 * jump from 2 to 5 is missing three turns in the middle. Those are segments
 * that were refused or never written — holes, and the kind of absence a
 * reader must not have to deduce by comparing a header against a count.
 *
 * Returns, per group key, the recorded turn indices absent immediately before
 * that group.
 */
export function missingTurnsBefore(groups: ActivityGroup[]): Map<string, number[]> {
  const out = new Map<string, number[]>()
  let expected = 0
  for (const group of groups) {
    if (group.turn === null) continue
    const index = group.turn.index
    if (index > expected) {
      const gap: number[] = []
      for (let i = expected; i < index; i += 1) gap.push(i)
      out.set(group.key, gap)
    }
    expected = Math.max(expected, index + 1)
  }
  return out
}

/**
 * The label for a replay stop, given the position the scrubber is at.
 *
 * The scrubber counts positions; a reader counts turns. With a complete
 * record the two agree, and with a missing segment they do not — so the stop
 * is named by the turn the journal recorded, which is the same number the
 * turn headings show.
 */
export function replayStopLabel(turns: TurnSlice[], at: number): number | null {
  if (at < 0) return null
  const turn = turns[at]
  return turn === undefined ? null : turn.index + 1
}
