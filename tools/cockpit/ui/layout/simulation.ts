/**
 * Force-directed layout for the Neural Workspace.
 *
 * Pure: no DOM, no worker API, no canvas. It takes nodes and edges, advances a
 * simulation, and writes positions into a flat array. That makes it testable
 * under `node --test` and keeps the worker wrapper down to message plumbing.
 *
 * ## Why hand-written
 *
 * A session can reach `workspace.maxNodes` — 5000. Naive repulsion is O(n²),
 * which is 25 million pair interactions per tick and unusable. A Barnes–Hut
 * quadtree brings that to O(n log n), and the whole thing is small enough to
 * read in one sitting — which matters more than usual for code that ships
 * inside something the user runs on their own machine with no CDN.
 *
 * ## What it must not do
 *
 * Invent anything. The simulation decides *where* a node is drawn and nothing
 * else: it never creates, merges or hides a node or an edge. A layout is a
 * convenience for the eye, and the graph it lays out is the graph the journal
 * recorded.
 */

export interface SimNode {
  id: string
  /** Index into the position arrays. */
  i: number
  x: number
  y: number
  vx: number
  vy: number
  /** Pinned by a drag: the simulation must not move it. */
  fixed: boolean
  /** Degree, used to size the node and to weight the centring pull. */
  degree: number
}

export interface SimEdge {
  from: number
  to: number
  /** Inferred edges pull a little less, so a correlation shapes less. */
  weight: number
}

export interface SimOptions {
  /** Repulsion strength between nodes. */
  charge: number
  /** Spring stiffness along edges. */
  stiffness: number
  /** Natural edge length. */
  springLength: number
  /** Pull toward the origin, so disconnected parts do not drift away. */
  gravity: number
  /** Velocity retained each tick. */
  damping: number
  /** Barnes–Hut opening angle: larger is faster and coarser. */
  theta: number
  /** Below this, the layout is considered settled and ticking can stop. */
  settleEnergy: number
}

export const DEFAULT_OPTIONS: SimOptions = {
  charge: 2600,
  stiffness: 0.045,
  springLength: 90,
  gravity: 0.012,
  damping: 0.84,
  theta: 0.9,
  settleEnergy: 0.012,
}

// --- a deterministic start -----------------------------------------------

/**
 * A small seeded generator, so one session always lays out the same way.
 *
 * Without this, two runs place the same graph differently and "it moved"
 * becomes ambiguous — the user cannot tell a change in the data from a change
 * in the random seed. Mulberry32: three lines, good enough for scattering
 * start positions.
 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A stable numeric seed from a session id. */
export function seedFrom(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

// --- the quadtree --------------------------------------------------------

/**
 * A Barnes–Hut quadtree, in flat arrays.
 *
 * Arrays rather than objects on purpose: at 5000 nodes this is rebuilt every
 * tick, and allocating ~10 000 short-lived objects per frame is what makes a
 * layout stutter. Each node of the tree is four slots in parallel arrays.
 */
class Quadtree {
  // Children indexes, -1 for empty. Four per tree node.
  private readonly child: Int32Array
  private readonly cx: Float64Array
  private readonly cy: Float64Array
  private readonly mass: Float64Array
  private readonly size: Float64Array
  private readonly minX: Float64Array
  private readonly minY: Float64Array
  /** The body in a leaf, or -1. */
  private readonly body: Int32Array
  private used = 1

  constructor(capacity: number, x0: number, y0: number, extent: number) {
    // Each insert can split a chain of cells; this bound is generous and the
    // tree refuses to grow past it rather than reallocating mid-build.
    const cells = Math.max(64, capacity * 4)
    this.child = new Int32Array(cells * 4).fill(-1)
    this.cx = new Float64Array(cells)
    this.cy = new Float64Array(cells)
    this.mass = new Float64Array(cells)
    this.size = new Float64Array(cells)
    this.minX = new Float64Array(cells)
    this.minY = new Float64Array(cells)
    this.body = new Int32Array(cells).fill(-1)

    this.minX[0] = x0
    this.minY[0] = y0
    this.size[0] = extent
  }

  private newCell(x0: number, y0: number, extent: number): number {
    if (this.used >= this.body.length) return -1
    const i = this.used
    this.used += 1
    this.minX[i] = x0
    this.minY[i] = y0
    this.size[i] = extent
    this.body[i] = -1
    this.mass[i] = 0
    this.cx[i] = 0
    this.cy[i] = 0
    this.child[i * 4] = -1
    this.child[i * 4 + 1] = -1
    this.child[i * 4 + 2] = -1
    this.child[i * 4 + 3] = -1
    return i
  }

  private quadrantOf(cell: number, x: number, y: number): number {
    const half = this.size[cell]! / 2
    const right = x >= this.minX[cell]! + half ? 1 : 0
    const bottom = y >= this.minY[cell]! + half ? 1 : 0
    return bottom * 2 + right
  }

  insert(index: number, x: number, y: number, xs: Float64Array, ys: Float64Array): void {
    let cell = 0
    for (let depth = 0; depth < 64; depth += 1) {
      // Running centre of mass, used when the cell is treated as one body.
      const m = this.mass[cell]! + 1
      this.cx[cell] = (this.cx[cell]! * this.mass[cell]! + x) / m
      this.cy[cell] = (this.cy[cell]! * this.mass[cell]! + y) / m
      this.mass[cell] = m

      const existing = this.body[cell]!
      const isLeaf = this.child[cell * 4] === -1

      if (isLeaf && existing === -1 && m === 1) {
        this.body[cell] = index
        return
      }

      if (isLeaf && existing !== -1) {
        // Split: push the sitting body down, then continue with the new one.
        this.body[cell] = -1
        const ex = xs[existing]!
        const ey = ys[existing]!
        // Two bodies at the identical point would recurse forever.
        if (Math.abs(ex - x) < 1e-6 && Math.abs(ey - y) < 1e-6) {
          this.body[cell] = existing
          return
        }
        const q = this.quadrantOf(cell, ex, ey)
        const made = this.makeChild(cell, q)
        if (made === -1) return
        this.child[cell * 4 + q] = made
        this.body[made] = existing
        this.mass[made] = 1
        this.cx[made] = ex
        this.cy[made] = ey
      }

      const q = this.quadrantOf(cell, x, y)
      let next = this.child[cell * 4 + q]!
      if (next === -1) {
        next = this.makeChild(cell, q)
        if (next === -1) return
        this.child[cell * 4 + q] = next
      }
      cell = next
    }
  }

  private makeChild(cell: number, quadrant: number): number {
    const half = this.size[cell]! / 2
    const x0 = this.minX[cell]! + (quadrant % 2 === 1 ? half : 0)
    const y0 = this.minY[cell]! + (quadrant >= 2 ? half : 0)
    return this.newCell(x0, y0, half)
  }

  /** Accumulate the repulsion on one body into `out`. */
  force(index: number, x: number, y: number, charge: number, theta: number, out: { fx: number; fy: number }): void {
    const stack: number[] = [0]
    while (stack.length > 0) {
      const cell = stack.pop()!
      const m = this.mass[cell]!
      if (m === 0) continue
      if (this.body[cell] === index && m === 1) continue

      let dx = this.cx[cell]! - x
      let dy = this.cy[cell]! - y
      let d2 = dx * dx + dy * dy
      if (d2 < 1e-6) {
        // Perfectly coincident: nudge deterministically so they separate.
        dx = 1e-3
        dy = 1e-3
        d2 = 2e-6
      }

      const isLeaf = this.child[cell * 4] === -1
      // The Barnes–Hut test: far enough away to treat the cell as one body.
      if (isLeaf || (this.size[cell]! * this.size[cell]!) / d2 < theta * theta) {
        const f = (-charge * m) / (d2 * Math.sqrt(d2))
        out.fx += dx * f
        out.fy += dy * f
        continue
      }

      for (let q = 0; q < 4; q += 1) {
        const c = this.child[cell * 4 + q]!
        if (c !== -1) stack.push(c)
      }
    }
  }
}

// --- the simulation ------------------------------------------------------

export class Simulation {
  readonly nodes: SimNode[]
  readonly edges: SimEdge[]
  readonly xs: Float64Array
  readonly ys: Float64Array
  private readonly options: SimOptions
  /** Cooling factor: the layout stops moving as this decays. */
  alpha = 1

  constructor(nodes: SimNode[], edges: SimEdge[], options: SimOptions = DEFAULT_OPTIONS) {
    this.nodes = nodes
    this.edges = edges
    this.options = options
    this.xs = new Float64Array(nodes.length)
    this.ys = new Float64Array(nodes.length)
    for (const n of nodes) {
      this.xs[n.i] = n.x
      this.ys[n.i] = n.y
    }
  }

  /**
   * Advance one tick. Returns the system's kinetic energy, so a caller can
   * stop when the layout has settled rather than animating forever.
   */
  tick(): number {
    const { charge, stiffness, springLength, gravity, damping, theta } = this.options
    const n = this.nodes.length
    if (n === 0) return 0

    // --- bounds, for the tree ------------------------------------------
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (let i = 0; i < n; i += 1) {
      const x = this.xs[i]!
      const y = this.ys[i]!
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
    const extent = Math.max(maxX - minX, maxY - minY, 1) * 1.2

    const tree = new Quadtree(n, minX - extent * 0.1, minY - extent * 0.1, extent)
    for (let i = 0; i < n; i += 1) tree.insert(i, this.xs[i]!, this.ys[i]!, this.xs, this.ys)

    // --- repulsion -------------------------------------------------------
    const out = { fx: 0, fy: 0 }
    const fx = new Float64Array(n)
    const fy = new Float64Array(n)
    for (let i = 0; i < n; i += 1) {
      out.fx = 0
      out.fy = 0
      tree.force(i, this.xs[i]!, this.ys[i]!, charge, theta, out)
      fx[i] = out.fx
      fy[i] = out.fy
    }

    // --- springs ---------------------------------------------------------
    for (const e of this.edges) {
      const dx = this.xs[e.to]! - this.xs[e.from]!
      const dy = this.ys[e.to]! - this.ys[e.from]!
      const d = Math.sqrt(dx * dx + dy * dy) || 1e-3
      const f = ((d - springLength) * stiffness * e.weight) / d
      const ax = dx * f
      const ay = dy * f
      fx[e.from] = fx[e.from]! + ax
      fy[e.from] = fy[e.from]! + ay
      fx[e.to] = fx[e.to]! - ax
      fy[e.to] = fy[e.to]! - ay
    }

    // --- gravity, integration -------------------------------------------
    let energy = 0
    for (let i = 0; i < n; i += 1) {
      const node = this.nodes[i]!
      if (node.fixed) {
        node.vx = 0
        node.vy = 0
        continue
      }

      const gx = -this.xs[i]! * gravity
      const gy = -this.ys[i]! * gravity

      node.vx = (node.vx + (fx[i]! + gx) * this.alpha) * damping
      node.vy = (node.vy + (fy[i]! + gy) * this.alpha) * damping

      // A speed cap keeps a dense cluster from launching a node off-screen.
      const speed = Math.hypot(node.vx, node.vy)
      const cap = 60
      if (speed > cap) {
        node.vx = (node.vx / speed) * cap
        node.vy = (node.vy / speed) * cap
      }

      this.xs[i] = this.xs[i]! + node.vx
      this.ys[i] = this.ys[i]! + node.vy
      node.x = this.xs[i]!
      node.y = this.ys[i]!
      energy += node.vx * node.vx + node.vy * node.vy
    }

    this.alpha *= 0.985
    return energy / n
  }

  /** True when motion has decayed below the settling threshold. */
  isSettled(energy: number): boolean {
    return energy < this.options.settleEnergy || this.alpha < 0.005
  }

  /** Pin a node where the user dropped it. */
  setFixed(index: number, x: number, y: number, fixed: boolean): void {
    const node = this.nodes[index]
    if (node === undefined) return
    node.fixed = fixed
    node.x = x
    node.y = y
    node.vx = 0
    node.vy = 0
    this.xs[index] = x
    this.ys[index] = y
  }

  /** Reheat after a change, so new nodes are placed rather than frozen out. */
  reheat(to = 0.6): void {
    this.alpha = Math.max(this.alpha, to)
  }
}

/**
 * Lay nodes out on a seeded spiral to start.
 *
 * A spiral rather than a uniform scatter: it separates the initial positions
 * enough that the first few ticks do useful work instead of untangling a
 * random pile, which visibly shortens how long a large graph takes to settle.
 */
export function seedPositions(count: number, seed: number): { x: number; y: number }[] {
  const random = seededRandom(seed)
  const out: { x: number; y: number }[] = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i += 1) {
    const radius = 24 * Math.sqrt(i + 1)
    const angle = i * golden + random() * 0.4
    out.push({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius })
  }
  return out
}
