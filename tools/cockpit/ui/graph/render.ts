/**
 * Canvas 2D drawing for the Neural Workspace. See `docs/DESIGN.md` §7.
 *
 * Separated from React on purpose: the graph redraws every animation frame
 * while a layout settles, and routing that through the component tree would
 * mean thousands of reconciliations a second. React owns the chrome; this owns
 * the pixels.
 *
 * ## What the audit changed here
 *
 * The previous version labelled **every** node and gave each one a glow. At
 * thirty nodes the centre of the canvas was an illegible stack of overlapping
 * text, and the halo was the clearest tell of a generated dashboard. Now:
 * labels are chosen by priority and **collision-tested**, so only what fits
 * legibly is drawn; there is no glow at all; nodes are smaller; and edges are
 * thin and low-alpha so the nodes carry the composition rather than the lines.
 */

import { BLOOM, CANVAS, INFERRED_EDGE, OBSERVED_EDGE, isDrawable, styleFor } from '../theme.ts'
import type { GraphEdge, GraphNode } from '../types.ts'

export interface Viewport {
  /** World units per screen pixel. */
  scale: number
  /** World coordinate at the canvas centre. */
  x: number
  y: number
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface RenderInput {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  dpr: number
  view: Viewport
  nodes: GraphNode[]
  edges: GraphEdge[]
  positions: Float64Array
  /** Node id -> index into `positions`. */
  indexOf: Map<string, number>
  selectedId: string | null
  hoverId: string | null
  /** Node ids currently passing the filters; others are dimmed, not removed. */
  visible: Set<string> | null
  /** Node ids in the replay window; outside it they are ghosted. */
  inWindow: Set<string> | null
  /** User preference: show as many labels as fit, or none but the focused. */
  labelMode: 'auto' | 'focus' | 'off'
  /**
   * Screen rectangles the chrome already occupies — toolbar, status strip,
   * legend, key hints — in canvas coordinates.
   *
   * The canvas does not own these; they are DOM elements floating over it.
   * Without them a label can be placed underneath the legend and simply be
   * unreadable, which no amount of label-to-label testing would catch.
   */
  reserved: Box[]
  reducedMotion: boolean
}

/** World point -> screen point. */
export function toScreen(view: Viewport, width: number, height: number, x: number, y: number): [number, number] {
  return [(x - view.x) * view.scale + width / 2, (y - view.y) * view.scale + height / 2]
}

/** Screen point -> world point. */
export function toWorld(view: Viewport, width: number, height: number, sx: number, sy: number): [number, number] {
  return [(sx - width / 2) / view.scale + view.x, (sy - height / 2) / view.scale + view.y]
}

/**
 * Node radius in world units, from its degree.
 *
 * Smaller than before: crowding was what forced labels to collide, and a
 * smaller node is also easier to tell apart by shape.
 */
export function radiusOf(node: GraphNode, degree: number): number {
  const base = node.kind === 'session' ? 8 : 5
  return base + Math.min(5, Math.sqrt(degree) * 1.3)
}

function pathShape(ctx: CanvasRenderingContext2D, shape: string, x: number, y: number, r: number): void {
  ctx.beginPath()
  switch (shape) {
    case 'diamond':
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r, y)
      ctx.lineTo(x, y + r)
      ctx.lineTo(x - r, y)
      ctx.closePath()
      break
    case 'triangle':
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r * 0.92, y + r * 0.72)
      ctx.lineTo(x - r * 0.92, y + r * 0.72)
      ctx.closePath()
      break
    case 'hexagon': {
      for (let i = 0; i < 6; i += 1) {
        const a = (Math.PI / 3) * i - Math.PI / 2
        const px = x + Math.cos(a) * r
        const py = y + Math.sin(a) * r
        if (i === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
      ctx.closePath()
      break
    }
    case 'pill': {
      const w = r * 1.7
      const h = r * 0.9
      ctx.roundRect(x - w, y - h, w * 2, h * 2, h)
      break
    }
    case 'rounded': {
      const s = r * 0.9
      ctx.roundRect(x - s, y - s, s * 2, s * 2, Math.max(1, s * 0.35))
      break
    }
    default:
      ctx.arc(x, y, r, 0, Math.PI * 2)
  }
}

/**
 * Trim a label to its informative end.
 *
 * Most labels here are paths and commands, where the distinguishing part is
 * the tail. Cutting the head keeps `…/gitfixture/parser.ts` rather than
 * `…/scratchpad/gitfi`.
 */
function clip(text: string, max: number): string {
  const t = text.trim()
  if (t.length <= max) return t
  if (t.includes('/') || t.includes('\\')) return `…${t.slice(-(max - 1))}`
  return `${t.slice(0, max - 1)}…`
}


function overlaps(a: Box, b: Box): boolean {
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y)
}

/**
 * The offscreen buffer the bloom is rendered into.
 *
 * Module-level and reused: allocating a canvas every frame is how a smooth
 * graph becomes a stuttering one. Created lazily so this module can still be
 * imported in Node, where the pure maths above is unit-tested and there is no
 * `document`.
 */
let fieldCanvas: HTMLCanvasElement | null = null

/** How strongly the bloom applies at this node count. See `BLOOM`. */
export function bloomStrength(nodeCount: number): number {
  if (nodeCount <= 0) return 0
  if (nodeCount <= BLOOM.fullBelow) return 1
  if (nodeCount >= BLOOM.zeroAbove) return 0
  return (BLOOM.zeroAbove - nodeCount) / (BLOOM.zeroAbove - BLOOM.fullBelow)
}

/**
 * Composite the graph's density as a soft field beneath the marks.
 *
 * Drawn at a quarter scale with additive blending, then blurred on the way
 * back up. Dimmed nodes — filtered out, or outside the replay window — do not
 * contribute, because the field should describe what you are actually looking
 * at rather than what the session once held.
 */
function drawBloom(
  input: RenderInput,
  degrees: Map<string, number>,
  screenOf: (id: string) => [number, number] | null,
  dimmed: (id: string) => boolean,
): void {
  const { ctx, width, height, nodes } = input
  const strength = bloomStrength(nodes.length)
  if (strength <= 0 || width <= 0 || height <= 0) return

  const fw = Math.max(1, Math.round(width / BLOOM.downscale))
  const fh = Math.max(1, Math.round(height / BLOOM.downscale))

  if (fieldCanvas === null) fieldCanvas = document.createElement('canvas')
  if (fieldCanvas.width !== fw || fieldCanvas.height !== fh) {
    fieldCanvas.width = fw
    fieldCanvas.height = fh
  }
  const fctx = fieldCanvas.getContext('2d')
  if (fctx === null) return

  fctx.clearRect(0, 0, fw, fh)
  fctx.globalCompositeOperation = 'lighter'

  let drew = false
  for (const node of nodes) {
    if (dimmed(node.id)) continue
    const p = screenOf(node.id)
    if (p === null) continue
    const x = p[0] / BLOOM.downscale
    const y = p[1] / BLOOM.downscale
    const style = styleFor(node.kind)
    const r = (radiusOf(node, degrees.get(node.id) ?? 0) * 6 + 42) / BLOOM.downscale

    /*
     * Non-finite coordinates are survivable everywhere else and fatal here.
     *
     * Before the worker's first frame — and for any node the layout has not
     * placed — a position can be NaN. `ctx.arc` quietly ignores that, which is
     * why the crisp layer never noticed; `createRadialGradient` throws, and an
     * exception inside the paint takes the whole page down with it. Found
     * exactly that way: a blank workspace and a TypeError in the console.
     *
     * Note that NaN fails every comparison, so a bounds test like `x < -80`
     * does NOT reject it — the check has to be explicit.
     */
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r) || r <= 0) continue
    // Generous margin: a blob just off-screen still lights the edge of the view.
    if (x < -80 || y < -80 || x > fw + 80 || y > fh + 80) continue
    const g = fctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, withAlpha(style.rim, BLOOM.peakAlpha))
    g.addColorStop(0.45, withAlpha(style.rim, BLOOM.peakAlpha * 0.35))
    g.addColorStop(1, withAlpha(style.rim, 0))
    fctx.fillStyle = g
    fctx.beginPath()
    fctx.arc(x, y, r, 0, Math.PI * 2)
    fctx.fill()
    drew = true
  }
  fctx.globalCompositeOperation = 'source-over'
  if (!drew) return

  ctx.save()
  ctx.globalAlpha = strength
  ctx.filter = `blur(${BLOOM.blur}px)`
  ctx.drawImage(fieldCanvas, 0, 0, width, height)
  ctx.restore()
}

/** `#rrggbb` plus an alpha, as the canvas wants it. */
function withAlpha(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** What one frame managed to say, for the status line. */
export interface DrawResult {
  /** Labels actually painted. */
  labels: number
  /** The most this frame was willing to paint. */
  labelCeiling: number
  /** Nodes that were eligible for a label at all. */
  labelCandidates: number
}

export function draw(input: RenderInput): DrawResult {
  const { ctx, width, height, dpr, view, nodes, edges, positions, indexOf } = input
  let labelsDrawn = 0
  let labelCeiling = 0
  let labelCandidates = 0

  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  /*
   * Cleared, not filled.
   *
   * The sky is a CSS layer behind this canvas — a very low-contrast radial
   * wash. Painting an opaque ground here would hide it, and painting the
   * gradient *into* the canvas would tint every node drawn over it, so a
   * family colour would read differently at the edge of the view than at the
   * centre. Clearing keeps the atmosphere in CSS and the data honest.
   */
  ctx.clearRect(0, 0, width, height)

  const degrees = new Map<string, number>()
  for (const e of edges) {
    degrees.set(e.from, (degrees.get(e.from) ?? 0) + 1)
    degrees.set(e.to, (degrees.get(e.to) ?? 0) + 1)
  }

  const screenOf = (id: string): [number, number] | null => {
    const i = indexOf.get(id)
    if (i === undefined) return null
    return toScreen(view, width, height, positions[i * 2]!, positions[i * 2 + 1]!)
  }

  const dimmed = (id: string): boolean => {
    if (input.visible !== null && !input.visible.has(id)) return true
    if (input.inWindow !== null && !input.inWindow.has(id)) return true
    return false
  }

  /** Nodes one hop from the selection: they stay bright and keep their labels. */
  const neighbours = new Set<string>()
  if (input.selectedId !== null) {
    for (const e of edges) {
      if (e.from === input.selectedId) neighbours.add(e.to)
      if (e.to === input.selectedId) neighbours.add(e.from)
    }
  }
  const focused = input.selectedId !== null

  /*
   * The bloom goes down first, under everything.
   *
   * Order is the guarantee: the field is composited, then edges and nodes are
   * drawn over it at full chroma. However warm the field gets, an inferred
   * relationship is still a coral dashed line on top of it rather than a hue
   * competing with it.
   */
  drawBloom(input, degrees, screenOf, dimmed)

  // --- edges, inferred first so solid lines sit on top -------------------
  const ordered = [...edges].sort(
    (a, b) => (a.provenance === 'inferred' ? 0 : 1) - (b.provenance === 'inferred' ? 0 : 1),
  )

  for (const edge of ordered) {
    // A correlation with no recorded basis is not drawn at all.
    if (!isDrawable(edge)) continue

    const a = screenOf(edge.from)
    const b = screenOf(edge.to)
    if (a === null || b === null) continue

    const style = edge.provenance === 'inferred' ? INFERRED_EDGE : OBSERVED_EDGE
    const faded = dimmed(edge.from) || dimmed(edge.to)
    const touching = focused && (edge.from === input.selectedId || edge.to === input.selectedId)

    let alpha = style.alpha
    if (faded) alpha *= 0.18
    else if (touching) alpha = Math.min(1, style.alpha + 0.45)
    else if (focused) alpha *= 0.4

    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = style.colour
    ctx.lineWidth = touching ? style.width + 0.6 : style.width
    ctx.setLineDash(style.dash)
    ctx.beginPath()
    ctx.moveTo(a[0], a[1])
    ctx.lineTo(b[0], b[1])
    ctx.stroke()
    ctx.restore()
  }

  // --- nodes -------------------------------------------------------------
  for (const node of nodes) {
    const p = screenOf(node.id)
    if (p === null) continue
    const [x, y] = p
    const r = radiusOf(node, degrees.get(node.id) ?? 0) * view.scale
    if (x < -40 || y < -40 || x > width + 40 || y > height + 40) continue

    const style = styleFor(node.kind)
    const faded = dimmed(node.id)
    const selected = node.id === input.selectedId
    const near = neighbours.has(node.id)
    const hovered = node.id === input.hoverId

    let alpha = 1
    if (faded) alpha = 0.14
    else if (focused && !selected && !near) alpha = 0.25

    ctx.save()
    ctx.globalAlpha = alpha

    // No glow. A flat fill and a 1px rim: the node reads as a plotted datum,
    // not as a light source.
    pathShape(ctx, style.shape, x, y, Math.max(2, r))
    ctx.fillStyle = style.colour
    ctx.fill()
    ctx.lineWidth = selected || hovered ? 1.6 : 1
    ctx.strokeStyle = selected ? CANVAS.selection : style.rim
    ctx.stroke()
    ctx.restore()
  }

  // --- labels, chosen by priority and collision-tested -------------------
  //
  // The fix for the worst defect in the audit. Every candidate is tested
  // against what is already on the canvas and skipped if it would overlap, so
  // the canvas shows as many as fit legibly and no more.
  //
  // "What is already on the canvas" includes the **nodes**, not just the other
  // labels. Testing labels against each other alone still let text land
  // squarely on a mark — which is what the first screenshot of the redesign
  // showed in the middle of the graph, a label obscuring the very node it was
  // naming. The occupied set is therefore seeded with every drawn node's box
  // before a single label is placed.
  if (input.labelMode !== 'off') {
    const placed: Box[] = [...input.reserved]
    for (const node of nodes) {
      if (dimmed(node.id)) continue
      const p = screenOf(node.id)
      if (p === null) continue
      const r = radiusOf(node, degrees.get(node.id) ?? 0) * view.scale + 2
      placed.push({ x: p[0] - r, y: p[1] - r, w: r * 2, h: r * 2 })
    }
    const nodeBoxes = placed.length // chrome + nodes; labels are counted above this

    const fontSize = Math.min(12, Math.max(9.5, 11 * Math.min(1.2, view.scale)))
    ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'

    const priority = (n: GraphNode): number => {
      if (n.id === input.selectedId) return 0
      if (n.id === input.hoverId) return 1
      if (neighbours.has(n.id)) return 2
      if (input.labelMode === 'focus') return Number.POSITIVE_INFINITY
      // Then the structurally important: high degree, and the session root.
      return 10 - Math.min(8, degrees.get(n.id) ?? 0)
    }

    const candidates = nodes
      .filter((n) => !dimmed(n.id))
      .map((n) => ({ n, p: priority(n) }))
      .filter((c) => Number.isFinite(c.p))
      .sort((a, b) => a.p - b.p)

    /*
     * A ceiling as well as collision testing: beyond this the canvas is busy
     * even when boxes happen not to intersect. One label per ~40,000 square
     * pixels — about twenty on a full-width canvas, which the first pass set
     * at thirty-two and which read as crowded.
     */
    /** Forced labels, kept apart so the second one can dodge the first. */
    const forced: Box[] = []

    const ceiling = input.labelMode === 'focus' ? 12 : Math.max(8, Math.round((width * height) / 40000))
    labelCeiling = ceiling
    labelCandidates = candidates.length

    for (const { n } of candidates) {
      /*
       * The node you selected is always named, and so is the one under the
       * pointer. Every other label is a courtesy that yields to collision;
       * these two are the answer to a question the user actually asked.
       *
       * This is not a nicety. The occupied set is seeded with every drawn
       * node's box, so at density almost any label overlaps something — and
       * `focus` mode, whose entire purpose is to name the selection and its
       * neighbours, drew **zero** labels on a 5,000-node graph with a node
       * selected. The one label that had to appear was the one being dropped.
       */
      const guaranteed = n.id === input.selectedId || n.id === input.hoverId

      if (!guaranteed && placed.length - nodeBoxes >= ceiling) break
      const p = screenOf(n.id)
      if (p === null) continue
      const [x, y] = p
      if (x < 0 || y < 0 || x > width || y > height) continue

      const r = radiusOf(n, degrees.get(n.id) ?? 0) * view.scale
      const text = clip(n.label, 30)
      const w = ctx.measureText(text).width
      let box: Box = { x: x - w / 2 - 3, y: y + r + 3, w: w + 6, h: fontSize + 4 }

      if (guaranteed) {
        /*
         * A forced label skips the collision test, which is exactly what made
         * it reliable — and exactly what would let it run off the canvas, hide
         * under the legend, or sit on top of the other forced label.
         *
         * So it is placed rather than merely drawn: clamped inside the
         * viewport, flipped above the node when there is no room below, and
         * moved off the chrome and off the other forced label when it can be.
         * Nothing here can reject it; the worst case is the clamped position.
         */
        const pad = 4
        const clampX = (bx: number) => Math.max(pad, Math.min(bx, width - box.w - pad))
        const below = y + r + 3
        const above = y - r - 3 - box.h
        const avoid = [...input.reserved, ...forced]
        const tries: Box[] = [
          { x: clampX(x - box.w / 2), y: below, w: box.w, h: box.h },
          { x: clampX(x - box.w / 2), y: above, w: box.w, h: box.h },
          { x: clampX(x + r + 6), y: y - box.h / 2, w: box.w, h: box.h },
          { x: clampX(x - r - 6 - box.w), y: y - box.h / 2, w: box.w, h: box.h },
        ].map((b) => ({ ...b, y: Math.max(pad, Math.min(b.y, height - box.h - pad)) }))

        box = tries.find((b) => !avoid.some((o) => overlaps(b, o))) ?? tries[0]!
        forced.push(box)
      }

      if (!guaranteed && placed.some((b) => overlaps(box, b))) continue
      placed.push(box)

      // A plate, so a label never sits directly on an edge.
      ctx.save()
      ctx.globalAlpha = 0.85
      ctx.fillStyle = CANVAS.labelPlate
      ctx.beginPath()
      ctx.roundRect(box.x, box.y, box.w, box.h, 3)
      ctx.fill()
      ctx.globalAlpha = 1
      ctx.fillStyle = n.id === input.selectedId ? CANVAS.selection : CANVAS.label
      // the text follows the box, which a clamp or a flip may have moved
      ctx.fillText(text, box.x + box.w / 2, box.y + 2)
      ctx.restore()
      labelsDrawn += 1
    }
  }

  // --- the selection ring, last so nothing covers it ---------------------
  /* (the result is returned at the end of the function) */
  if (input.selectedId !== null) {
    const p = screenOf(input.selectedId)
    if (p !== null) {
      const node = nodes.find((n) => n.id === input.selectedId)
      const r = node === undefined ? 8 : radiusOf(node, degrees.get(node.id) ?? 0) * view.scale
      ctx.save()
      ctx.strokeStyle = CANVAS.selection
      ctx.globalAlpha = 0.9
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.arc(p[0], p[1], r + 6, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }
  }

  ctx.restore()
  return { labels: labelsDrawn, labelCeiling, labelCandidates }
}

/**
 * The node under a screen point, or null.
 *
 * Searched newest-first so a node drawn on top is the one picked, which is
 * what the eye expects.
 */
export function hitTest(
  input: Pick<RenderInput, 'view' | 'width' | 'height' | 'nodes' | 'positions' | 'indexOf' | 'edges'>,
  sx: number,
  sy: number,
): GraphNode | null {
  const degrees = new Map<string, number>()
  for (const e of input.edges) {
    degrees.set(e.from, (degrees.get(e.from) ?? 0) + 1)
    degrees.set(e.to, (degrees.get(e.to) ?? 0) + 1)
  }

  for (let i = input.nodes.length - 1; i >= 0; i -= 1) {
    const node = input.nodes[i]!
    const index = input.indexOf.get(node.id)
    if (index === undefined) continue
    const [x, y] = toScreen(
      input.view,
      input.width,
      input.height,
      input.positions[index * 2]!,
      input.positions[index * 2 + 1]!,
    )
    // A generous target: small nodes still need a comfortable hit area.
    const r = Math.max(8, radiusOf(node, degrees.get(node.id) ?? 0) * input.view.scale)
    if ((sx - x) ** 2 + (sy - y) ** 2 <= (r + 4) ** 2) return node
  }
  return null
}

/** Screen-space room the chrome needs, which the graph must not be framed into. */
export interface Inset {
  left: number
  top: number
  right: number
  bottom: number
}

export const NO_INSET: Inset = { left: 0, top: 0, right: 0, bottom: 0 }

/**
 * A view that fits every laid-out node, with a margin, inside the *free* part
 * of the canvas.
 *
 * `inset` is the room the chrome occupies. Without it the identity block sat
 * directly on top of graph marks: measured at 1440x900, 760 opaque node pixels
 * fell inside the hero box, and 68px display type over a lit node rim dropped
 * local contrast to about 1.6:1. The fix is not to dim the graph or move the
 * text — it is to frame the graph into the space that is actually free, so the
 * two never occupy the same pixels in the first place.
 *
 * This changes the *view*, never the layout: node positions are untouched, so
 * the shape of the session is exactly what the worker computed.
 */
export function fitView(
  positions: Float64Array,
  width: number,
  height: number,
  inset: Inset = NO_INSET,
): Viewport {
  if (positions.length === 0) return { scale: 1, x: 0, y: 0 }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!
    const y = positions[i + 1]!
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }

  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)

  /*
   * The free box. Guarded so a large inset on a small canvas cannot collapse
   * it: below a third of the canvas the inset is ignored, because a graph
   * squeezed into a sliver is worse than one the chrome overlaps.
   */
  const freeW = width - inset.left - inset.right
  const freeH = height - inset.top - inset.bottom
  const usable = freeW >= width / 3 && freeH >= height / 3
  const w = usable ? freeW : width
  const h = usable ? freeH : height

  // A wider margin than before: labels extend below their nodes, and a graph
  // pressed against the edge of the canvas reads as cropped.
  const scale = Math.min(w / (spanX * 1.3), h / (spanY * 1.3), 2)
  const safe = Math.max(0.04, scale)

  /*
   * Centre on the free box rather than on the canvas. The offset is in world
   * units, so it has to be divided by the scale.
   */
  const cx = usable ? (inset.left - inset.right) / 2 / safe : 0
  const cy = usable ? (inset.top - inset.bottom) / 2 / safe : 0

  return { scale: safe, x: (minX + maxX) / 2 - cx, y: (minY + maxY) / 2 - cy }
}
