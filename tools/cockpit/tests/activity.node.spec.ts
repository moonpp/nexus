/**
 * The Activity view's guarantees.
 *
 * Activity is the only place that claims to show the session *as recorded*.
 * That claim is worth exactly as much as the tests behind it, so the ordering
 * rule, the "nothing recorded is dropped" rule and the separation of the
 * kinds of absence are checked here rather than trusted.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  WITHHELD,
  absenceOf,
  activityGroups,
  edgeIndex,
  missingTurnsBefore,
  replayStopLabel,
  standingOf,
} from '../ui/panels/activity-model.ts'
import {
  NO_FILTERS,
  isFiltered,
  reconcileFilters,
  type Filters,
} from '../ui/panels/filters-model.ts'
import type { GraphEdge, GraphNode, GraphPayload, SessionDetail } from '../ui/types.ts'

function node(id: string, at: number, label = id, turnId?: string): GraphNode {
  return { id, kind: 'tool', label, at, ...(turnId === undefined ? {} : { turnId }) }
}

function payload(over: Partial<GraphPayload> = {}): GraphPayload {
  return {
    sessionId: 's',
    nodes: [],
    edges: [],
    danglingEdges: [],
    turns: [],
    complete: true,
    warnings: [],
    rejected: [],
    ...over,
  }
}

// === recording order =====================================================

test('the list follows recording order, not the clock', () => {
  /*
   * A turn's `nodeIds` array *is* the order the journal wrote them. Timestamps
   * can tie, or arrive out of order across a boundary; the array cannot. If
   * this view ever sorts by `at` it stops being a record and becomes a
   * reconstruction, so the two are deliberately put in conflict here.
   */
  const graph = payload({
    nodes: [node('c', 300), node('a', 100), node('b', 200)],
    // written c, a, b — with timestamps that would sort a, b, c
    turns: [{ turnId: 't1', index: 0, at: 100, nodeIds: ['c', 'a', 'b'], edgeIds: [] }],
  })
  const groups = activityGroups(graph)
  assert.equal(groups.length, 1)
  assert.deepEqual(
    groups[0]!.items.map((n) => n.id),
    ['c', 'a', 'b'],
    'the view re-sorted the record',
  )
})

test('turns are read in index order', () => {
  const graph = payload({
    nodes: [node('x', 10), node('y', 20)],
    turns: [
      { turnId: 't1', index: 0, at: 10, nodeIds: ['x'], edgeIds: [] },
      { turnId: 't2', index: 1, at: 20, nodeIds: ['y'], edgeIds: [] },
    ],
  })
  assert.deepEqual(
    activityGroups(graph).map((g) => g.turn?.turnId),
    ['t1', 't2'],
  )
})

// === nothing recorded is dropped =========================================

test('an event no turn claimed is still shown, and leads the list', () => {
  /*
   * The session node typically belongs to no turn. Omitting it would be the
   * view quietly editing the record down to what fits its own shape.
   */
  const graph = payload({
    nodes: [node('session', 1), node('a', 10)],
    turns: [{ turnId: 't1', index: 0, at: 10, nodeIds: ['a'], edgeIds: [] }],
  })
  const groups = activityGroups(graph)
  assert.equal(groups.length, 2)
  assert.equal(groups[0]!.turn, null)
  assert.deepEqual(groups[0]!.items.map((n) => n.id), ['session'])
})

test('every recorded node appears exactly once', () => {
  const graph = payload({
    nodes: ['a', 'b', 'c', 'd'].map((id, i) => node(id, i * 10)),
    turns: [
      { turnId: 't1', index: 0, at: 0, nodeIds: ['a', 'b'], edgeIds: [] },
      { turnId: 't2', index: 1, at: 20, nodeIds: ['c'], edgeIds: [] },
    ],
  })
  const seen = activityGroups(graph).flatMap((g) => g.items.map((n) => n.id))
  assert.equal(seen.length, 4, 'a recorded node was dropped or duplicated')
  assert.equal(new Set(seen).size, 4)
  assert.ok(seen.includes('d'), 'the unclaimed node vanished')
})

test('a turn naming a node the journal does not hold contributes no phantom', () => {
  const graph = payload({
    nodes: [node('a', 10)],
    turns: [{ turnId: 't1', index: 0, at: 10, nodeIds: ['a', 'ghost'], edgeIds: [] }],
  })
  assert.deepEqual(activityGroups(graph)[0]!.items.map((n) => n.id), ['a'])
})

// === the kinds of absence stay apart =====================================

test('withheld, unlabelled and present are three different answers', () => {
  assert.equal(absenceOf(node('a', 1, `ran a tool ${WITHHELD}`)), 'withheld')
  assert.equal(absenceOf(node('b', 1, '   ')), 'unlabelled')
  assert.equal(absenceOf(node('c', 1, 'wrote a file')), 'present')
})

test('a filter and a replay stop set a row back; neither removes it', () => {
  const n = node('a', 10)
  const graph = payload({
    nodes: [n],
    turns: [{ turnId: 't1', index: 0, at: 10, nodeIds: ['a'], edgeIds: [] }],
  })
  // Even when the node survives neither, the group still carries it.
  assert.equal(activityGroups(graph)[0]!.items.length, 1)
  const standing = standingOf(n, new Set<string>(), new Set<string>())
  assert.deepEqual(standing, { filteredOut: true, outOfWindow: true })
  assert.deepEqual(standingOf(n, null, null), { filteredOut: false, outOfWindow: false })
})

// === provenance stays attached ===========================================

test('the edge index gives a node both directions of every relationship', () => {
  const edges: GraphEdge[] = [
    { id: 'e1', from: 'a', to: 'b', kind: 'calls', provenance: 'observed', basis: '', at: 1 },
    { id: 'e2', from: 'c', to: 'a', kind: 'follows', provenance: 'inferred', basis: 'step order', at: 2 },
  ]
  const index = edgeIndex(edges)
  assert.deepEqual(index.get('a')?.map((e) => e.id), ['e1', 'e2'])
  assert.deepEqual(index.get('b')?.map((e) => e.id), ['e1'])
  assert.equal(index.get('c')?.[0]?.provenance, 'inferred')
})

// === what the component must keep doing ==================================

test('Activity never renders an inferred relationship without its basis', () => {
  /*
   * The canvas refuses to draw a basis-less inferred edge. A list has no such
   * refusal available — hiding the row would hide a recorded relationship —
   * so it must name the absence instead. This checks the component still
   * says so rather than printing an empty field.
   */
  const src = readFileSync(new URL('../ui/panels/Activity.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('none recorded'), 'a basis-less inferred edge is rendered blank')
  assert.ok(/isInferred\s*&&/.test(src), 'basis is not gated on the edge being inferred')
})

test('Activity reads the graph payload, never the capped latestEvents digest', () => {
  /*
   * `latestEvents` is newest-first and truncated. Building a history from it
   * would silently cap and reverse the record — the exact failure this view
   * exists to avoid.
   */
  const src = readFileSync(new URL('../ui/panels/Activity.tsx', import.meta.url), 'utf8')
  // Comments are allowed to name it — the header explains why it is not used.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.equal(code.includes('latestEvents'), false, 'Activity fell back to the digest')
  assert.ok(code.includes('activityGroups('), 'Activity does not build from the turns')
})

test('Activity is a full-width view, not a side panel', () => {
  /*
   * It began life as a fourth instrument in the 360px contextual surface.
   * The workflow needs it to own the middle of the screen, so it is a view
   * with its own tab. This asserts the shape rather than the old wiring.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(/type View =(?: '[a-z]+' \|?)+/.test(app), 'there is no view mode')
  assert.ok(/'activity'/.test(app), 'activity is not one of the views')
  assert.ok(app.includes('activity-view'), 'the full-width view is never rendered')
  assert.ok(app.includes('<Activity'), 'the view renders no Activity')
  assert.equal(
    /\['activity', 'Activity'\],\s*\['analytics'/.test(app),
    false,
    'Activity is still registered as a contextual instrument',
  )
})

test('switching to Activity does not unmount the graph canvas', () => {
  /*
   * Unmounting it would discard the force layout and the pan/zoom the user
   * arrived at, so returning to the graph would silently reset it. The canvas
   * must stay mounted and be covered.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  const canvas = app.indexOf('<GraphCanvas')
  assert.ok(canvas > 0, 'the canvas is gone')
  const before = app.slice(0, canvas)
  const open = (before.match(/\{view === 'activity'/g) ?? []).length
  assert.equal(open, 0, 'the canvas renders inside a view conditional')
})

// === holes between turns =================================================

test('a record that starts at turn index 1 reports turn 1 as missing', () => {
  /*
   * This is a real case from the live journal: the only readable segment was
   * turn index 1, so the view headed it "Turn 2" while the summary said
   * "1 turn". Correct, and impossible to read. The absent turn is now stated.
   */
  const graph = payload({
    nodes: [node('a', 10)],
    turns: [{ turnId: 't2', index: 1, at: 10, nodeIds: ['a'], edgeIds: [] }],
  })
  const gaps = missingTurnsBefore(activityGroups(graph))
  assert.deepEqual(gaps.get('turn:t2'), [0])
})

test('a run of absent turns is reported as a range', () => {
  const graph = payload({
    nodes: [node('a', 10), node('b', 50)],
    turns: [
      { turnId: 't1', index: 0, at: 10, nodeIds: ['a'], edgeIds: [] },
      { turnId: 't5', index: 4, at: 50, nodeIds: ['b'], edgeIds: [] },
    ],
  })
  const gaps = missingTurnsBefore(activityGroups(graph))
  assert.equal(gaps.has('turn:t1'), false, 'the first turn is not a gap')
  assert.deepEqual(gaps.get('turn:t5'), [1, 2, 3])
})

test('a complete record reports no holes at all', () => {
  const graph = payload({
    nodes: [node('a', 10), node('b', 20)],
    turns: [
      { turnId: 't1', index: 0, at: 10, nodeIds: ['a'], edgeIds: [] },
      { turnId: 't2', index: 1, at: 20, nodeIds: ['b'], edgeIds: [] },
    ],
  })
  assert.equal(missingTurnsBefore(activityGroups(graph)).size, 0)
})

// === a filter that outlives its session ==================================

test('a model filter the new session cannot satisfy is dropped, and reported', () => {
  /*
   * The model list is per-session. Carried across a switch the term matches
   * no turn, and the new session reads as empty rather than filtered.
   */
  const detail = { models: [{ actual: 'claude-opus-5', engineResolved: 'claude-opus-5' }] } as unknown as SessionDetail
  const before: Filters = { kinds: new Set(['tool']), provenance: 'inferred', model: 'claude-sonnet-5-5', query: 'write' }
  const { filters, droppedModel } = reconcileFilters(before, detail)
  assert.equal(droppedModel, 'claude-sonnet-5-5')
  assert.equal(filters.model, '', 'the impossible term survived')
  // everything else is a question about the record and stays asked
  assert.deepEqual([...filters.kinds], ['tool'])
  assert.equal(filters.provenance, 'inferred')
  assert.equal(filters.query, 'write')
})

test('a model filter the new session can satisfy is kept untouched', () => {
  const detail = { models: [{ actual: 'claude-opus-5', engineResolved: 'claude-opus-5' }] } as unknown as SessionDetail
  const before: Filters = { ...NO_FILTERS, model: 'claude-opus-5' }
  const { filters, droppedModel } = reconcileFilters(before, detail)
  assert.equal(droppedModel, null)
  assert.equal(filters.model, 'claude-opus-5')
})

test('reconciling an unfiltered view changes nothing', () => {
  const { filters, droppedModel } = reconcileFilters(NO_FILTERS, null)
  assert.equal(droppedModel, null)
  assert.equal(isFiltered(filters), false)
})

test('Activity says so when a filter hides the entire session', () => {
  const src = readFileSync(new URL('../ui/panels/Activity.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('allFilteredOut'), 'the all-filtered case is not detected')
  assert.ok(
    src.includes('excludes every event'),
    'an entirely filtered session is indistinguishable from an empty one',
  )
})

// === replay addresses positions, labels recorded turns ===================

test('a group knows both its recorded turn and its scrubber position', () => {
  /*
   * Found with a 12-turn fixture whose turn 7 segment is absent. Activity was
   * seeking by recorded index while the scrubber and the replay window used
   * the array position, so after the hole the window ran one whole turn ahead
   * of what the list claimed: "Turn 9" was labelled ahead while every one of
   * its events was already inside the window.
   */
  const graph = payload({
    nodes: ['a', 'b', 'c'].map((id, i) => node(id, i * 10)),
    turns: [
      { turnId: 't0', index: 0, at: 0, nodeIds: ['a'], edgeIds: [] },
      // index 1 is missing: its segment was never written
      { turnId: 't2', index: 2, at: 20, nodeIds: ['b'], edgeIds: [] },
      { turnId: 't3', index: 3, at: 30, nodeIds: ['c'], edgeIds: [] },
    ],
  })
  const groups = activityGroups(graph)
  assert.deepEqual(groups.map((g) => g.pos), [0, 1, 2], 'positions are not contiguous')
  assert.deepEqual(groups.map((g) => g.turn?.index), [0, 2, 3], 'recorded indices were rewritten')
  // the third group is at position 2 but is "Turn 4" to a reader
  assert.equal(groups[2]!.pos, 2)
  assert.equal(groups[2]!.turn!.index + 1, 4)
})

test('a replay stop is named by the turn the journal recorded', () => {
  const turns = [
    { turnId: 't0', index: 0, at: 0, nodeIds: [], edgeIds: [] },
    { turnId: 't2', index: 2, at: 20, nodeIds: [], edgeIds: [] },
  ]
  // position 1 is the second stop, but it is turn 3 in the record
  assert.equal(replayStopLabel(turns, 1), 3)
  assert.equal(replayStopLabel(turns, 0), 1)
  assert.equal(replayStopLabel(turns, -1), null, 'the live view is not a stop')
  assert.equal(replayStopLabel(turns, 9), null, 'a stop past the end names nothing')
})

test('the loose group is never a replay stop', () => {
  const graph = payload({
    nodes: [node('session', 1), node('a', 10)],
    turns: [{ turnId: 't0', index: 0, at: 10, nodeIds: ['a'], edgeIds: [] }],
  })
  const groups = activityGroups(graph)
  assert.equal(groups[0]!.pos, -1, 'the unattributed group claims a scrubber position')
  assert.equal(groups[1]!.pos, 0)
})

test('Activity seeks by position, not by recorded index', () => {
  const src = readFileSync(new URL('../ui/panels/Activity.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes('onSeek(pos)'), 'Activity still seeks by recorded index')
  assert.equal(/onSeek\(index\)/.test(src), false, 'a seek by recorded index survived')
})

// === live updates must not reset what you were doing =====================

test('a live segment refreshes the session without resetting the view', () => {
  /*
   * Measured before the fix, on a session gaining a segment while open:
   * selection `n40` became null and "replay stopped at turn 4" became live.
   * A recording session writes a segment every turn, so that made selecting
   * an event or pausing replay last exactly until the next turn.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(
    /loadSession\(event\.sessionId, 'refresh'\)/.test(app),
    'an incoming segment still re-opens the session',
  )
  assert.ok(/mode: 'open' \| 'refresh'/.test(app), 'loadSession has no refresh mode')
  // the resets must sit behind the open-mode guard, not run unconditionally
  const body = app.slice(app.indexOf('const loadSession'), app.indexOf('useEffect(() => {', app.indexOf('const loadSession')))
  const guard = body.indexOf("if (mode === 'open') {")
  assert.ok(guard > 0, 'there is no open-only branch')
  for (const reset of ['setSelectedNode(null)', 'setTurnAt(-1)', 'setPlaying(false)']) {
    assert.ok(body.includes(reset), `${reset} vanished entirely`)
    assert.ok(body.indexOf(reset) > guard, `${reset} runs on a refresh too`)
  }
})

test('a rejected credential sends the page to the gate, not to reconnecting for ever', () => {
  /*
   * A restarted cockpit mints a new per-run token. EventSource reports an
   * error with no status and retries indefinitely, so the page sat on
   * "reconnecting" while showing stale rows that looked live.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(app.includes('diagnose'), 'a stream error is never diagnosed')
  assert.ok(
    /Unauthenticated\) setAuthed\(false\)/.test(app),
    'a 401 on the probe does not return the page to the gate',
  )
})

// === the record can gain a turn in the middle ============================

test('replay position is held by turn identity, not array position', () => {
  /*
   * "The journal only appends" turned out to be false. A segment that was
   * unreadable can become readable, and the reader does pick it up — which
   * inserts a turn *before* the one being watched and slides every later
   * position down by one. Measured: parked on Turn 4 of a record whose third
   * segment was corrupt, the segment was repaired and the stop silently
   * became Turn 3.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(app.includes('stopTurnIdRef'), 'the stop is not remembered by turn id')
  assert.ok(
    /findIndex\(\(t\) => t\.turnId === id\)/.test(app),
    'the position is never recomputed from the remembered turn id',
  )
  assert.ok(app.includes('const seekTo'), 'seeks do not go through a recorder')
  assert.equal(
    /onSeek=\{setTurnAt\}/.test(app),
    false,
    'a seek still bypasses the identity recorder',
  )
})

test('a late session response cannot overwrite the session you moved to', () => {
  /*
   * Switching sessions while a read is in flight let the slow response paint
   * the old session's data under the new session's label, with no error.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(app.includes('loadTicketRef'), 'loads are not ticketed')
  assert.ok(
    /if \(ticket !== loadTicketRef\.current\) return/.test(app),
    'a superseded response is still applied',
  )
})

// === the OS reduced-motion preference ====================================

test('the OS reduced-motion preference is read at load and followed afterwards', () => {
  /*
   * Reading it once at mount meant someone who turned "reduce motion" on
   * while the cockpit was open had to reload before anything changed. Verified
   * through a proxy harness that replaces `matchMedia` for that one query:
   * initial load applies `calm`, and a later change flips transitions between
   * 0.14s and 0s in both directions.
   */
  const app = readFileSync(new URL('../ui/App.tsx', import.meta.url), 'utf8')
  assert.ok(
    /useState\(\s*\(\) => window\.matchMedia\?\.\('\(prefers-reduced-motion: reduce\)'\)/.test(app),
    'the preference is not read at load',
  )
  assert.ok(
    /addEventListener\('change', onChange\)/.test(app),
    'the page never subscribes to preference changes',
  )
  assert.ok(
    /removeEventListener\('change', onChange\)/.test(app),
    'the subscription is never cleaned up',
  )
})
