/**
 * Label coverage on a crowded canvas.
 *
 * Measured on a 5,000-node session: `auto` named 2 nodes out of 5,000, and
 * `focus` — the mode whose whole purpose is to name the selection and its
 * neighbours — named **none**. The occupied set is seeded with every drawn
 * node's box, so at density almost any label overlaps something and is
 * dropped, including the label for the node the user had just selected.
 *
 * These tests drive `draw` against a stub 2D context and count what it
 * actually painted, so the rule survives changes to the placement heuristic.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { draw } from '../ui/graph/render.ts'
import type { GraphEdge, GraphNode } from '../ui/types.ts'

/*
 * The bloom field builds an offscreen canvas through `document`, and it runs
 * on graphs below a few hundred nodes — which the edge-placement cases here
 * are. A minimal stand-in lets those cases exercise the real `draw`; nothing
 * in these tests asserts anything about the bloom itself.
 */
if (typeof (globalThis as { document?: unknown }).document === 'undefined') {
  const offscreenCtx = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'createRadialGradient' || prop === 'createLinearGradient') {
          return () => ({ addColorStop: () => undefined })
        }
        return () => undefined
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D
  ;(globalThis as { document?: unknown }).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => offscreenCtx }),
  }
}

/** A 2D context that records the text it was asked to paint. */
function stubContext(): { ctx: CanvasRenderingContext2D; texts: string[] } {
  const texts: string[] = []
  const ctx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'measureText') return (t: string) => ({ width: t.length * 6 })
        if (prop === 'createRadialGradient') return () => ({ addColorStop: () => undefined })
        if (prop === 'createLinearGradient') return () => ({ addColorStop: () => undefined })
        if (prop === 'fillText') return (t: string) => { texts.push(t) }
        if (prop === 'canvas') return { width: 1440, height: 900 }
        return () => undefined
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D
  return { ctx, texts }
}

/** A dense blob: every node packed close enough that labels must collide. */
function crowded(n: number): {
  nodes: GraphNode[]
  edges: GraphEdge[]
  positions: Float64Array
  indexOf: Map<string, number>
} {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const positions = new Float64Array(n * 2)
  const indexOf = new Map<string, number>()
  for (let i = 0; i < n; i += 1) {
    const id = `n${i}`
    nodes.push({ id, kind: 'tool', label: `event number ${i} with an ordinary label`, at: 1000 + i })
    indexOf.set(id, i)
    // a tight grid in the middle of the viewport: guaranteed overlap
    positions[i * 2] = (i % 40) * 8 - 160
    positions[i * 2 + 1] = Math.floor(i / 40) * 8 - 160
    if (i > 0) {
      edges.push({
        id: `e${i}`, from: id, to: `n${i - 1}`, kind: 'caused-by',
        provenance: 'observed', basis: '', at: 1000 + i,
      })
    }
  }
  return { nodes, edges, positions, indexOf }
}

function render(
  n: number,
  labelMode: 'auto' | 'focus' | 'off',
  selectedId: string | null,
): { labels: number; labelCeiling: number; texts: string[] } {
  const { ctx, texts } = stubContext()
  const { nodes, edges, positions, indexOf } = crowded(n)
  const result = draw({
    ctx, width: 1440, height: 900, dpr: 1,
    view: { x: 0, y: 0, scale: 1 },
    nodes, edges, positions, indexOf,
    selectedId, hoverId: null,
    visible: null, inWindow: null,
    labelMode, reserved: [], reducedMotion: true,
  })
  return { labels: result.labels, labelCeiling: result.labelCeiling, texts }
}

test('draw reports how many nodes it managed to name', () => {
  /*
   * Above 300 nodes deliberately: below that the bloom field is drawn, and it
   * builds an offscreen canvas through `document`, which does not exist here.
   * Labels are what this spec is about, so it stays on the no-bloom side.
   */
  const r = render(400, 'auto', null)
  assert.equal(typeof r.labels, 'number')
  assert.ok(r.labelCeiling > 0, 'no ceiling was reported')
  assert.equal(r.labels, r.texts.length, 'the reported count disagrees with what was painted')
})

test('the selected node is named even when the canvas is too crowded for labels', () => {
  /*
   * The regression this exists for: on a packed graph every candidate label
   * collided, so `focus` mode drew nothing at all — including the label for
   * the node that had just been selected from Activity. Revealing an event in
   * the graph is useless if the graph will not say which dot it is.
   */
  const crowdedNoSelection = render(1200, 'focus', null)
  assert.equal(crowdedNoSelection.labels, 0, 'focus mode names something with nothing selected')

  const withSelection = render(1200, 'focus', 'n600')
  assert.ok(withSelection.labels >= 1, 'the selected node was not named on a crowded canvas')
  assert.ok(
    withSelection.texts.some((t) => t.includes('600')),
    `the label painted was not the selected node: ${withSelection.texts.join(' | ')}`,
  )
})

test('the selected node is named in auto mode too, however dense', () => {
  const r = render(2000, 'auto', 'n1234')
  assert.ok(
    r.texts.some((t) => t.includes('1234')),
    'the selection lost its label to the collision test',
  )
})

test('labels stay off when labels are off, selection included', () => {
  const r = render(500, 'off', 'n250')
  assert.equal(r.labels, 0)
  assert.deepEqual(r.texts, [])
})

test('the ceiling still bounds ordinary labels on a sparse canvas', () => {
  /*
   * The guarantee is for the selection and the hover, not a licence for every
   * label to ignore the budget.
   */
  const nodes: GraphNode[] = []
  const positions = new Float64Array(400 * 2)
  const indexOf = new Map<string, number>()
  for (let i = 0; i < 400; i += 1) {
    const id = `n${i}`
    nodes.push({ id, kind: 'tool', label: `n${i}`, at: i })
    indexOf.set(id, i)
    positions[i * 2] = (i % 20) * 120 - 1200
    positions[i * 2 + 1] = Math.floor(i / 20) * 120 - 1200
  }
  const { ctx } = stubContext()
  const r = draw({
    ctx, width: 1440, height: 900, dpr: 1, view: { x: 0, y: 0, scale: 1 },
    nodes, edges: [], positions, indexOf,
    selectedId: null, hoverId: null, visible: null, inWindow: null,
    labelMode: 'auto', reserved: [], reducedMotion: true,
  })
  assert.ok(r.labels <= r.labelCeiling, `${r.labels} labels drawn against a ceiling of ${r.labelCeiling}`)
})

// === a forced label still has to be readable =============================

/** Drive one node at an exact screen position and report its label box. */
function placeOne(
  screenX: number,
  screenY: number,
  opts: { reserved?: { x: number; y: number; w: number; h: number }[]; hoverAt?: [number, number] } = {},
): { boxes: { x: number; y: number; w: number; h: number }[]; labels: number } {
  const boxes: { x: number; y: number; w: number; h: number }[] = []
  const texts: string[] = []
  const ctx = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'measureText') return (t: string) => ({ width: t.length * 6 })
        if (prop === 'createRadialGradient') return () => ({ addColorStop: () => undefined })
        if (prop === 'createLinearGradient') return () => ({ addColorStop: () => undefined })
        if (prop === 'roundRect') return (x: number, y: number, w: number, h: number) => { boxes.push({ x, y, w, h }) }
        if (prop === 'fillText') return (t: string) => { texts.push(t) }
        if (prop === 'canvas') return { width: 1440, height: 900 }
        return () => undefined
      },
      set: () => true,
    },
  ) as unknown as CanvasRenderingContext2D

  const nodes: GraphNode[] = [{ id: 'sel', kind: 'tool', label: 'the selected event', at: 1 }]
  const indexOf = new Map([['sel', 0]])
  // view is identity, so world coordinates are screen coordinates minus centre
  const positions = new Float64Array([screenX - 720, screenY - 450])
  if (opts.hoverAt) {
    nodes.push({ id: 'hov', kind: 'tool', label: 'the hovered event', at: 2 })
    indexOf.set('hov', 1)
  }
  const pos = opts.hoverAt
    ? new Float64Array([screenX - 720, screenY - 450, opts.hoverAt[0] - 720, opts.hoverAt[1] - 450])
    : positions

  const r = draw({
    ctx, width: 1440, height: 900, dpr: 1, view: { x: 0, y: 0, scale: 1 },
    nodes, edges: [], positions: pos, indexOf,
    selectedId: 'sel', hoverId: opts.hoverAt ? 'hov' : null,
    visible: null, inWindow: null, labelMode: 'focus',
    reserved: opts.reserved ?? [], reducedMotion: true,
  })
  return { boxes, labels: r.labels }
}

const inside = (b: { x: number; y: number; w: number; h: number }) =>
  b.x >= 0 && b.y >= 0 && b.x + b.w <= 1440 && b.y + b.h <= 900

const hits = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y

test('a forced label at any edge stays inside the canvas', () => {
  const corners: [number, number][] = [[2, 450], [1438, 450], [720, 2], [720, 898], [4, 896], [1436, 4]]
  for (const [x, y] of corners) {
    const { boxes, labels } = placeOne(x, y)
    assert.equal(labels, 1, `no label was drawn at ${x},${y}`)
    const box = boxes[boxes.length - 1]!
    assert.ok(inside(box), `label at ${x},${y} left the canvas: ${JSON.stringify(box)}`)
  }
})

test('a forced label moves off the chrome when it can', () => {
  // a legend occupying the bottom-left, where the label would naturally fall
  const legend = { x: 0, y: 820, w: 420, h: 80 }
  const { boxes, labels } = placeOne(120, 800, { reserved: [legend] })
  assert.equal(labels, 1)
  const box = boxes[boxes.length - 1]!
  assert.ok(inside(box), 'the label left the canvas avoiding the chrome')
  assert.equal(hits(box, legend), false, `the label sits under the legend: ${JSON.stringify(box)}`)
})

test('the selected and hovered labels do not land on each other', () => {
  // two nodes close enough that the default placement would collide
  const { boxes, labels } = placeOne(700, 450, { hoverAt: [700, 462] })
  assert.equal(labels, 2, 'both forced labels should be drawn')
  const [a, b] = boxes.slice(-2) as [
    { x: number; y: number; w: number; h: number },
    { x: number; y: number; w: number; h: number },
  ]
  assert.ok(inside(a) && inside(b), 'a forced label left the canvas')
  assert.equal(hits(a, b), false, `forced labels overlap: ${JSON.stringify(a)} ${JSON.stringify(b)}`)
})
