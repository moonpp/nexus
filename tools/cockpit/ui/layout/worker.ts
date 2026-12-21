/**
 * The layout worker.
 *
 * Message plumbing only: the simulation lives in `simulation.ts`, pure and
 * unit-tested. This keeps the force calculation off the main thread, which is
 * the whole reason a 5000-node graph stays draggable — at that size a tick is
 * roughly 12 ms, and doing it inline would halve the frame rate before
 * anything was drawn.
 *
 * Positions go back as a transferable `Float64Array`, so a frame costs no
 * structured-clone copy of 5000 objects.
 */

import { Simulation, seedPositions, type SimEdge, type SimNode } from './simulation.ts'
import type { WorkerRequest } from '../types.ts'

/**
 * The worker global, named locally.
 *
 * `declare const self` would collide with the DOM lib's own `self`, and
 * pulling in the WebWorker lib alongside DOM collides on a dozen more names.
 * One narrow alias is less trouble than either.
 */
interface WorkerScope {
  onmessage: ((event: { data: WorkerRequest }) => void) | null
  postMessage: (message: unknown, transfer?: ArrayBufferLike[]) => void
}
const scope = globalThis as unknown as WorkerScope

let sim: Simulation | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let ticks = 0

function stop(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

/** Send the current positions, copied into a fresh transferable buffer. */
function emit(settled: boolean): void {
  if (sim === null) return
  const n = sim.nodes.length
  const positions = new Float64Array(n * 2)
  for (let i = 0; i < n; i += 1) {
    positions[i * 2] = sim.xs[i]!
    positions[i * 2 + 1] = sim.ys[i]!
  }
  scope.postMessage({ type: 'frame', positions, settled, ticks }, [positions.buffer])
}

/**
 * Run the simulation in slices.
 *
 * A short `setTimeout` between batches rather than a tight loop: it lets the
 * worker receive a pin message mid-layout, so dragging stays responsive while
 * a large graph is still settling.
 */
function run(): void {
  stop()
  const step = (): void => {
    if (sim === null) return
    let energy = 0
    // A few ticks per frame: more progress per message, still interruptible.
    for (let i = 0; i < 3; i += 1) {
      energy = sim.tick()
      ticks += 1
    }
    const settled = sim.isSettled(energy)
    emit(settled)
    if (!settled && ticks < 4000) timer = setTimeout(step, 16)
    else timer = null
  }
  timer = setTimeout(step, 0)
}

scope.onmessage = (event): void => {
  const message = event.data

  if (message.type === 'layout') {
    const start = seedPositions(message.nodes.length, message.seed)
    const nodes: SimNode[] = message.nodes.map((n, i) => ({
      id: n.id,
      i,
      x: start[i]!.x,
      y: start[i]!.y,
      vx: 0,
      vy: 0,
      fixed: false,
      degree: n.degree,
    }))
    const edges: SimEdge[] = message.edges
    sim = new Simulation(nodes, edges)
    ticks = 0

    if (message.reducedMotion) {
      /*
       * Reduced motion: settle silently, then show the finished layout.
       *
       * Someone who asks not to be shown movement should not be shown a
       * hundred frames of a graph rearranging itself. The result is the same
       * layout, arrived at without the animation.
       */
      let energy = Infinity
      while (ticks < 600 && !sim.isSettled(energy)) {
        energy = sim.tick()
        ticks += 1
      }
      emit(true)
      return
    }

    run()
    return
  }

  if (message.type === 'pin') {
    if (sim === null) return
    sim.setFixed(message.index, message.x, message.y, message.fixed)
    sim.reheat(0.35)
    // A drag must move the graph even if it had already settled.
    if (timer === null) run()
    return
  }

  if (message.type === 'stop') {
    stop()
    sim = null
  }
}
