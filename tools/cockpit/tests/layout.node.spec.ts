/**
 * The force layout: correctness, determinism, and the performance the graph
 * view depends on.
 *
 * Pure, so it runs under `node --test` with no DOM. The benchmark assertions
 * are deliberately loose — a CI machine is not a workstation — but they do
 * fail if the quadtree is removed and the simulation goes quadratic, which is
 * the regression worth catching.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_OPTIONS,
  Simulation,
  seedFrom,
  seedPositions,
  seededRandom,
  type SimEdge,
  type SimNode,
} from '../ui/layout/simulation.ts'

/** A connected graph of `n` nodes, each joined to a few earlier ones. */
function build(n: number, seed = 1): { nodes: SimNode[]; edges: SimEdge[] } {
  const positions = seedPositions(n, seed)
  const nodes: SimNode[] = positions.map((p, i) => ({
    id: `n${i}`,
    i,
    x: p.x,
    y: p.y,
    vx: 0,
    vy: 0,
    fixed: false,
    degree: 0,
  }))

  const random = seededRandom(seed)
  const edges: SimEdge[] = []
  for (let i = 1; i < n; i += 1) {
    const to = Math.floor(random() * i)
    edges.push({ from: i, to, weight: 1 })
    nodes[i]!.degree += 1
    nodes[to]!.degree += 1
  }
  return { nodes, edges }
}

// --- determinism ---------------------------------------------------------

test('the same seed always produces the same starting positions', () => {
  // Without this, "the graph moved" cannot be told from "the seed changed".
  assert.deepEqual(seedPositions(50, 7), seedPositions(50, 7))
  assert.notDeepEqual(seedPositions(50, 7), seedPositions(50, 8))
})

test('a session id maps to a stable seed', () => {
  assert.equal(seedFrom('session-a'), seedFrom('session-a'))
  assert.notEqual(seedFrom('session-a'), seedFrom('session-b'))
})

test('two runs of the same simulation agree exactly', () => {
  const a = build(120)
  const b = build(120)
  const simA = new Simulation(a.nodes, a.edges)
  const simB = new Simulation(b.nodes, b.edges)
  for (let i = 0; i < 40; i += 1) {
    simA.tick()
    simB.tick()
  }
  for (let i = 0; i < a.nodes.length; i += 1) {
    assert.equal(simA.xs[i], simB.xs[i], `node ${i} x diverged`)
    assert.equal(simA.ys[i], simB.ys[i], `node ${i} y diverged`)
  }
})

// --- it must actually lay out --------------------------------------------

test('a simulation settles rather than running forever', () => {
  const { nodes, edges } = build(200)
  const sim = new Simulation(nodes, edges)

  let energy = Infinity
  let ticks = 0
  while (ticks < 600 && !sim.isSettled(energy)) {
    energy = sim.tick()
    ticks += 1
  }

  assert.ok(sim.isSettled(energy), `did not settle in ${ticks} ticks (energy ${energy})`)
  assert.ok(ticks < 600)
})

test('edges end up shorter than unrelated pairs, averaged over the graph', () => {
  /*
   * The property a force layout actually guarantees, stated over the whole
   * graph rather than one pair.
   *
   * A four-node line is not a valid test of this: every node repels every
   * other, so a free pair settles at the repulsion/gravity equilibrium, which
   * here is *shorter* than the spring's natural length. Averaged across a
   * real graph, though, adjacency must show up as proximity — otherwise the
   * picture means nothing.
   */
  const { nodes, edges } = build(300)
  const sim = new Simulation(nodes, edges)
  for (let i = 0; i < 300; i += 1) sim.tick()

  const distance = (a: number, b: number) => Math.hypot(sim.xs[a]! - sim.xs[b]!, sim.ys[a]! - sim.ys[b]!)

  let edgeTotal = 0
  for (const e of edges) edgeTotal += distance(e.from, e.to)
  const meanEdge = edgeTotal / edges.length

  const adjacent = new Set(edges.map((e) => `${Math.min(e.from, e.to)}:${Math.max(e.from, e.to)}`))
  const random = seededRandom(99)
  let pairTotal = 0
  let pairs = 0
  while (pairs < 2000) {
    const a = Math.floor(random() * nodes.length)
    const b = Math.floor(random() * nodes.length)
    if (a === b) continue
    if (adjacent.has(`${Math.min(a, b)}:${Math.max(a, b)}`)) continue
    pairTotal += distance(a, b)
    pairs += 1
  }
  const meanPair = pairTotal / pairs

  console.log(`     mean edge ${meanEdge.toFixed(0)} vs mean unrelated pair ${meanPair.toFixed(0)}`)
  assert.ok(meanEdge < meanPair, `edges (${meanEdge.toFixed(0)}) must be shorter than unrelated pairs (${meanPair.toFixed(0)})`)
})

test('no position becomes NaN or infinite, even from a degenerate start', () => {
  // Every node at the origin is the worst case for a repulsion term with a
  // distance in the denominator.
  const nodes: SimNode[] = Array.from({ length: 40 }, (_, i) => ({
    id: `n${i}`,
    i,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    fixed: false,
    degree: 0,
  }))
  const sim = new Simulation(nodes, [])
  for (let i = 0; i < 80; i += 1) sim.tick()

  for (let i = 0; i < nodes.length; i += 1) {
    assert.ok(Number.isFinite(sim.xs[i]!), `node ${i} x is ${sim.xs[i]}`)
    assert.ok(Number.isFinite(sim.ys[i]!), `node ${i} y is ${sim.ys[i]}`)
  }
})

test('an empty graph ticks without throwing', () => {
  const sim = new Simulation([], [])
  assert.equal(sim.tick(), 0)
})

test('a single node stays put rather than drifting', () => {
  const nodes: SimNode[] = [{ id: 'a', i: 0, x: 10, y: 10, vx: 0, vy: 0, fixed: false, degree: 0 }]
  const sim = new Simulation(nodes, [])
  for (let i = 0; i < 200; i += 1) sim.tick()
  // Gravity pulls it to the origin; what matters is that it converges.
  assert.ok(Math.hypot(sim.xs[0]!, sim.ys[0]!) < 12)
})

// --- dragging ------------------------------------------------------------

test('a fixed node does not move, and still pushes its neighbours', () => {
  const { nodes, edges } = build(60)
  const sim = new Simulation(nodes, edges)
  sim.setFixed(0, 500, 500, true)

  for (let i = 0; i < 100; i += 1) sim.tick()

  assert.equal(sim.xs[0], 500)
  assert.equal(sim.ys[0], 500)
  // Its neighbour was dragged toward it rather than ignoring it.
  const neighbour = edges.find((e) => e.to === 0 || e.from === 0)
  assert.ok(neighbour !== undefined)
  const other = neighbour.from === 0 ? neighbour.to : neighbour.from
  assert.ok(Math.hypot(sim.xs[other]! - 500, sim.ys[other]! - 500) < 1200)
})

test('releasing a node lets it move again', () => {
  const { nodes, edges } = build(30)
  const sim = new Simulation(nodes, edges)
  sim.setFixed(0, 300, 300, true)
  for (let i = 0; i < 20; i += 1) sim.tick()
  sim.setFixed(0, 300, 300, false)
  sim.reheat()
  for (let i = 0; i < 60; i += 1) sim.tick()
  assert.ok(sim.xs[0] !== 300 || sim.ys[0] !== 300)
})

test('reheating raises alpha so new nodes are placed, not frozen out', () => {
  const { nodes, edges } = build(20)
  const sim = new Simulation(nodes, edges)
  for (let i = 0; i < 300; i += 1) sim.tick()
  const cold = sim.alpha
  sim.reheat()
  assert.ok(sim.alpha > cold)
})

// --- performance ---------------------------------------------------------

/** Milliseconds for one tick, averaged, after a warm-up. */
function msPerTick(n: number, ticks = 10): number {
  const { nodes, edges } = build(n)
  const sim = new Simulation(nodes, edges)
  sim.tick()

  const started = performance.now()
  for (let i = 0; i < ticks; i += 1) sim.tick()
  return (performance.now() - started) / ticks
}

test('100 nodes tick well inside a frame', () => {
  const ms = msPerTick(100, 20)
  console.log(`      100 nodes: ${ms.toFixed(2)} ms/tick`)
  assert.ok(ms < 16, `${ms.toFixed(2)} ms/tick is slower than a 60fps frame`)
})

test('1000 nodes tick inside a frame', () => {
  const ms = msPerTick(1000, 10)
  console.log(`     1000 nodes: ${ms.toFixed(2)} ms/tick`)
  assert.ok(ms < 40, `${ms.toFixed(2)} ms/tick`)
})

test('5000 nodes stay interactive, which quadratic repulsion would not', () => {
  const ms = msPerTick(5000, 5)
  console.log(`     5000 nodes: ${ms.toFixed(2)} ms/tick`)
  // 5000² is 25M pair interactions; anything near that lands in seconds, not
  // milliseconds. This bound is what the quadtree buys.
  assert.ok(ms < 400, `${ms.toFixed(2)} ms/tick — has the quadtree stopped being used?`)
})

test('cost grows far slower than the square of the node count', () => {
  // The property, independent of the machine: ten times the nodes must not
  // cost a hundred times the time.
  const small = msPerTick(500, 8)
  const large = msPerTick(5000, 4)
  const ratio = large / Math.max(small, 0.001)
  console.log(`     500 → 5000 nodes: ${ratio.toFixed(1)}× (quadratic would be ~100×)`)
  assert.ok(ratio < 45, `${ratio.toFixed(1)}× suggests the layout has gone quadratic`)
})

test('the default options are the ones the benchmarks ran against', () => {
  // A silent tuning change would invalidate every number above.
  assert.equal(DEFAULT_OPTIONS.theta, 0.9)
  assert.ok(DEFAULT_OPTIONS.charge > 0)
  assert.ok(DEFAULT_OPTIONS.damping > 0 && DEFAULT_OPTIONS.damping < 1)
})
