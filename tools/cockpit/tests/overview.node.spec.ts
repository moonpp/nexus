/**
 * The derived structural overview.
 *
 * The danger in any aggregate view is that it starts asserting things the
 * record never said. These tests hold it to three rules: it only counts what
 * the journal wrote, it never merges observed with inferred, and it always
 * leaves a way back to the individual relationships.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { edgesOfLink, eventsInTurn, turnOverview } from '../ui/graph/overview.ts'
import type { GraphEdge, GraphNode, GraphPayload, TurnSlice } from '../ui/types.ts'

function node(id: string, kind = 'tool'): GraphNode {
  return { id, kind, label: id, at: 1 }
}
function edge(
  id: string,
  from: string,
  to: string,
  provenance: 'observed' | 'inferred' = 'observed',
  basis = '',
): GraphEdge {
  return { id, from, to, kind: 'caused-by', provenance, basis, at: 1 }
}
function turn(turnId: string, index: number, nodeIds: string[]): TurnSlice {
  return { turnId, index, at: index * 1000, nodeIds, edgeIds: [] }
}
function payload(over: Partial<GraphPayload> = {}): GraphPayload {
  return {
    sessionId: 's', nodes: [], edges: [], danglingEdges: [], turns: [],
    complete: true, warnings: [], rejected: [], ...over,
  }
}

// === it only counts what the record holds ================================

test('groups are the recorded turns, in recording order', () => {
  const g = payload({
    nodes: [node('a'), node('b'), node('c')],
    turns: [turn('t0', 0, ['a']), turn('t2', 2, ['b', 'c'])],
  })
  const o = turnOverview(g)
  assert.deepEqual(o.groups.map((x) => x.turnId), ['t0', 't2'])
  assert.deepEqual(o.groups.map((x) => x.index), [0, 2], 'recorded indices were rewritten')
  assert.deepEqual(o.groups.map((x) => x.pos), [0, 1], 'scrubber positions are wrong')
  assert.deepEqual(o.groups.map((x) => x.events), [1, 2])
})

test('a turn naming an event the payload does not hold does not inflate the count', () => {
  const g = payload({ nodes: [node('a')], turns: [turn('t0', 0, ['a', 'ghost'])] })
  assert.equal(turnOverview(g).groups[0]!.events, 1)
})

test('events belonging to no turn are reported, not dropped', () => {
  const g = payload({
    nodes: [node('session'), node('a')],
    turns: [turn('t0', 0, ['a'])],
  })
  const o = turnOverview(g)
  assert.equal(o.unattributed, 1, 'the unattributed event vanished from the summary')
})

// === provenance is never merged ==========================================

test('an aggregate link keeps observed and inferred apart', () => {
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t1', 1, ['b'])],
    edges: [
      edge('e1', 'a', 'b', 'observed'),
      edge('e2', 'a', 'b', 'inferred', 'step order'),
      edge('e3', 'b', 'a', 'inferred', 'step order'),
    ],
  })
  const [link] = turnOverview(g).links
  assert.ok(link, 'no link between the two turns')
  assert.equal(link.observed, 1)
  assert.equal(link.inferred, 2)
  assert.equal(link.observed + link.inferred, 3, 'the aggregate lost a relationship')
})

test('relationships inside a turn stay inside it and keep their provenance', () => {
  const g = payload({
    nodes: [node('a'), node('b'), node('c')],
    turns: [turn('t0', 0, ['a', 'b', 'c'])],
    edges: [edge('e1', 'a', 'b', 'observed'), edge('e2', 'b', 'c', 'inferred', 'why')],
  })
  const o = turnOverview(g)
  assert.equal(o.links.length, 0, 'an internal relationship became a link between groups')
  assert.equal(o.groups[0]!.internalObserved, 1)
  assert.equal(o.groups[0]!.internalInferred, 1)
})

test('both directions between the same pair are one link, not two', () => {
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t1', 1, ['b'])],
    edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'a')],
  })
  const o = turnOverview(g)
  assert.equal(o.links.length, 1)
  assert.equal(o.links[0]!.observed, 2)
})

// === the detail is always reachable ======================================

test('a link carries the ids of every relationship it stands for', () => {
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t1', 1, ['b'])],
    edges: [edge('e1', 'a', 'b'), edge('e2', 'a', 'b', 'inferred', 'same turn')],
  })
  const o = turnOverview(g)
  assert.deepEqual([...o.links[0]!.edgeIds].sort(), ['e1', 'e2'])
  const back = edgesOfLink(g, o.links[0]!)
  assert.equal(back.length, 2, 'the underlying relationships cannot be recovered')
  assert.equal(
    back.find((e) => e.provenance === 'inferred')?.basis,
    'same turn',
    'the recorded basis was lost on the way through the aggregate',
  )
})

test('drilling into a group yields exactly that turn’s events', () => {
  const g = payload({
    nodes: [node('a'), node('b'), node('c')],
    turns: [turn('t0', 0, ['a', 'b']), turn('t1', 1, ['c'])],
  })
  assert.deepEqual([...eventsInTurn(g, 't0')].sort(), ['a', 'b'])
  assert.deepEqual([...eventsInTurn(g, 't1')], ['c'])
  assert.deepEqual([...eventsInTurn(g, 'nope')], [], 'an unknown turn invented events')
})

// === the shape it reports is the shape the record has ====================

test('adjacency is reported, not assumed', () => {
  const g = payload({
    nodes: [node('a'), node('b'), node('c')],
    turns: [turn('t0', 0, ['a']), turn('t1', 1, ['b']), turn('t2', 2, ['c'])],
    edges: [edge('e1', 'a', 'b'), edge('e2', 'a', 'c')],
  })
  const o = turnOverview(g)
  const byPair = new Map(o.links.map((l) => [`${l.fromTurnId}-${l.toTurnId}`, l]))
  assert.equal(byPair.get('t0-t1')?.adjacent, true)
  assert.equal(byPair.get('t0-t2')?.adjacent, false, 'a link spanning two turns was called adjacent')
})

test('kind counts describe a group without becoming its identity', () => {
  const g = payload({
    nodes: [node('a', 'tool'), node('b', 'tool'), node('c', 'request')],
    turns: [turn('t0', 0, ['a', 'b', 'c'])],
  })
  const kinds = turnOverview(g).groups[0]!.kinds
  assert.deepEqual(kinds, [{ kind: 'tool', count: 2 }, { kind: 'request', count: 1 }])
})

test('an empty record summarises to nothing rather than failing', () => {
  const o = turnOverview(payload())
  assert.deepEqual(o.groups, [])
  assert.deepEqual(o.links, [])
  assert.equal(o.unattributed, 0)
})

// === holes are stated, not implied =======================================

test('a turn the record skips is reported, not left to be noticed', () => {
  /*
   * The summary headed straight from Turn 6 to Turn 8 and let the reader work
   * out that one was missing. Activity names its holes; a view that merely
   * skipped would be the one place in the product where an absence is implied.
   */
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t2', 2, ['b'])],
  })
  const groups = turnOverview(g).groups
  assert.deepEqual(groups[0]!.missingBefore, [], 'the first turn invented a hole before it')
  assert.deepEqual(groups[1]!.missingBefore, [1], 'the skipped turn was not reported')
})

test('a run of skipped turns is reported as a run', () => {
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t5', 5, ['b'])],
  })
  assert.deepEqual(turnOverview(g).groups[1]!.missingBefore, [1, 2, 3, 4])
})

test('a record starting at turn index 1 reports the missing first turn', () => {
  const g = payload({ nodes: [node('a')], turns: [turn('t1', 1, ['a'])] })
  assert.deepEqual(turnOverview(g).groups[0]!.missingBefore, [0])
})

test('a complete record reports no holes', () => {
  const g = payload({
    nodes: [node('a'), node('b')],
    turns: [turn('t0', 0, ['a']), turn('t1', 1, ['b'])],
  })
  assert.ok(turnOverview(g).groups.every((x) => x.missingBefore.length === 0))
})
