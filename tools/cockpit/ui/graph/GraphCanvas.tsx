/**
 * The graph canvas: layout, drawing, and every interaction.
 *
 * React owns the chrome around it; this component owns one `<canvas>` and
 * drives it directly. Positions arrive from the worker as a `Float64Array`
 * and are drawn on an animation frame — they never become React state,
 * because a thousand position updates a second through a reconciler is how a
 * graph view becomes unusable.
 *
 * ## What the audit changed here
 *
 * The canvas used to be a bare rectangle with one line of key hints wedged
 * under it, and it chose label density by itself from a node count. Three
 * things came out of the audit (`docs/DESIGN.md` §7):
 *
 * - **Label density is the user's choice, not a heuristic.** `auto` draws as
 *   many as fit without colliding; `focus` draws only the selection and its
 *   neighbours; `off` draws none. A dense graph stays readable in all three.
 * - **Zoom and fit are visible controls.** They were keyboard-only, which is
 *   not discoverable, and a graph you cannot reframe reads as broken.
 * - **The legend belongs over the picture it explains** — and with it the two
 *   counts that admit a gap: relationships refused for having no basis, and
 *   edges naming a node the journal does not contain. Those belong on the
 *   drawing, not filed away in a panel nobody opens.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { draw, fitView, hitTest, toScreen, toWorld, type Inset, type Viewport } from './render.ts'
import { seedFrom } from '../layout/simulation.ts'
import { Icon } from '../Icons.tsx'
import { count } from '../plural.ts'
import { INFERRED_EDGE, OBSERVED_EDGE } from '../theme.ts'
import type { GraphEdge, GraphNode, LayoutFrame } from '../types.ts'

/** How many labels to draw. Cycled from the toolbar, named in words. */
type LabelMode = 'auto' | 'focus' | 'off'

const NEXT_MODE: Record<LabelMode, LabelMode> = { auto: 'focus', focus: 'off', off: 'auto' }
const MODE_ABOUT: Record<LabelMode, string> = {
  auto: 'Labels: as many as fit without overlapping. Click for the selection only.',
  focus: 'Labels: the selected node and its neighbours only. Click to turn them off.',
  off: 'Labels: none. Click to show as many as fit.',
}

export interface GraphCanvasProps {
  sessionId: string
  nodes: GraphNode[]
  edges: GraphEdge[]
  selectedId: string | null
  onSelect: (id: string | null) => void
  /** Node ids passing the filters. Null means everything passes. */
  visible: Set<string> | null
  /** Node ids inside the replay window. Null means the whole session. */
  inWindow: Set<string> | null
  reducedMotion: boolean
  onStatus: (status: { ticks: number; settled: boolean }) => void
  /** Inferred relationships refused for carrying no basis. Never hidden. */
  undrawable: number
  /** Edges naming a node the journal does not contain. */
  dangling: number
  /** Layout progress, so the canvas can say it is still moving. */
  status: { ticks: number; settled: boolean }
  /** How many nodes the last frame managed to name. */
  labels?: { labels: number; labelCeiling: number; labelCandidates: number }
}

export function GraphCanvas(props: GraphCanvasProps): JSX.Element {
  /*
   * Label coverage from the most recent frame.
   *
   * Written on every frame and read on a timer rather than pushed into React
   * state per frame — the draw loop must not cause a render.
   */
  const labelStatsRef = useRef<{ labels: number; labelCeiling: number; labelCandidates: number }>({
    labels: 0,
    labelCeiling: 0,
    labelCandidates: 0,
  })
  const [labelStats, setLabelStats] = useState(labelStatsRef.current)
  useEffect(() => {
    const timer = setInterval(() => {
      const next = labelStatsRef.current
      setLabelStats((prev) =>
        prev.labels === next.labels && prev.labelCandidates === next.labelCandidates ? prev : { ...next },
      )
    }, 500)
    return () => clearInterval(timer)
  }, [])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const positionsRef = useRef<Float64Array>(new Float64Array(0))
  const viewRef = useRef<Viewport>({ scale: 1, x: 0, y: 0 })
  const frameRef = useRef<number | null>(null)
  const hoverRef = useRef<string | null>(null)
  const draggingRef = useRef<{ id: string; index: number } | null>(null)
  const panRef = useRef<{ sx: number; sy: number; vx: number; vy: number } | null>(null)
  const hasFitted = useRef(false)
  /** Set once the user pans or zooms, so an automatic fit never overrides them. */
  const userMovedRef = useRef(false)

  const [size, setSize] = useState({ width: 800, height: 600 })
  const [labelMode, setLabelMode] = useState<LabelMode>('auto')
  const [, forceRedraw] = useState(0)

  /**
   * The canvas box, read from the DOM rather than from state.
   *
   * State is one frame behind at best and, when a `ResizeObserver` callback
   * does not arrive, indefinitely wrong — which showed up as a canvas stuck
   * at its initial size while CSS stretched it, and would have put every
   * click a few hundred pixels from the node it looked like it hit. The
   * observer still drives re-renders; it is no longer the source of truth
   * for geometry.
   */
  const measure = useCallback((): { width: number; height: number } => {
    const wrap = wrapRef.current
    if (wrap === null || wrap.clientWidth === 0) return size
    return { width: wrap.clientWidth, height: wrap.clientHeight }
  }, [size])

  const indexOf = useMemo(() => {
    const map = new Map<string, number>()
    props.nodes.forEach((n, i) => map.set(n.id, i))
    return map
  }, [props.nodes])

  const degreeOf = useMemo(() => {
    const d = new Map<string, number>()
    for (const e of props.edges) {
      d.set(e.from, (d.get(e.from) ?? 0) + 1)
      d.set(e.to, (d.get(e.to) ?? 0) + 1)
    }
    return d
  }, [props.edges])

  // --- the canvas tracks its box ---------------------------------------
  useEffect(() => {
    const wrap = wrapRef.current
    if (wrap === null) return
    const observer = new ResizeObserver(() => {
      setSize({ width: wrap.clientWidth, height: wrap.clientHeight })
    })
    observer.observe(wrap)
    setSize({ width: wrap.clientWidth, height: wrap.clientHeight })
    return () => observer.disconnect()
  }, [])

  // --- the layout worker ------------------------------------------------
  useEffect(() => {
    hasFitted.current = false
    positionsRef.current = new Float64Array(props.nodes.length * 2)

    const worker = new Worker('worker.js')
    workerRef.current = worker

    worker.onmessage = (event: MessageEvent<LayoutFrame>) => {
      const frame = event.data
      if (frame.type !== 'frame') return
      positionsRef.current = frame.positions
      /*
       * Fit twice: once so the first frame is not off-screen, and again when
       * the layout settles, because the graph expands a great deal while it
       * untangles and a fit to the opening frame leaves nodes cropped.
       *
       * Both are skipped once the user has panned or zoomed — their view is
       * theirs, and nothing should yank it back.
       */
      if (frame.positions.length > 0 && !userMovedRef.current) {
        if (!hasFitted.current || frame.settled) {
          viewRef.current = fitView(frame.positions, measure().width, measure().height, insetOf())
          hasFitted.current = true
        }
      }
      props.onStatus({ ticks: frame.ticks, settled: frame.settled })
      scheduleDraw()
    }

    worker.postMessage({
      type: 'layout',
      // Seeded from the session, so one session always lays out the same way
      // and "it moved" can only mean the data changed.
      seed: seedFrom(props.sessionId),
      nodes: props.nodes.map((n) => ({ id: n.id, degree: degreeOf.get(n.id) ?? 0 })),
      edges: props.edges
        .map((e) => ({
          from: indexOf.get(e.from) ?? -1,
          to: indexOf.get(e.to) ?? -1,
          // An inferred relationship shapes the picture a little less than a
          // stated one.
          weight: e.provenance === 'inferred' ? 0.55 : 1,
        }))
        .filter((e) => e.from >= 0 && e.to >= 0),
      reducedMotion: props.reducedMotion,
    })

    return () => {
      worker.postMessage({ type: 'stop' })
      worker.terminate()
      workerRef.current = null
    }
    // Re-laying out on every prop change would restart the simulation
    // constantly; it is the graph's identity and shape that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId, props.nodes, props.edges, props.reducedMotion])

  // --- drawing ----------------------------------------------------------
  /**
   * The rectangles the floating chrome occupies, in canvas coordinates.
   *
   * Read from the DOM on every paint rather than hard-coded, because these
   * elements change size with their contents — the legend grows two rows when
   * the journal has gaps to report, and the session dock collapses to a
   * spine — and a hard-coded box would be wrong exactly when it mattered.
   *
   * The query is **document-wide**, not scoped to this component's wrapper.
   * Under "Observatory" the canvas is full-bleed and the docks float over it
   * as siblings rather than children, so a wrapper-scoped query would miss
   * them entirely and labels would be placed underneath the session dock. Any
   * element that covers the sky marks itself `data-chrome` and is reserved,
   * wherever it sits in the tree.
   */
  const reservedBoxes = useCallback((): { x: number; y: number; w: number; h: number }[] => {
    const wrap = wrapRef.current
    if (wrap === null) return []
    const origin = wrap.getBoundingClientRect()
    const boxes: { x: number; y: number; w: number; h: number }[] = []
    for (const el of document.querySelectorAll('[data-chrome]')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      // A few pixels of air, so a label never crowds the chrome's edge.
      boxes.push({ x: r.left - origin.left - 4, y: r.top - origin.top - 4, w: r.width + 8, h: r.height + 8 })
    }
    return boxes
  }, [])

  /**
   * How much room the chrome claims on each edge of the canvas.
   *
   * Derived from the same `data-chrome` elements the label placer already
   * avoids, but used for a different job: `fitView` frames the graph into
   * what is left, so nodes are never laid under the identity block. Only
   * elements that actually hug an edge contribute — a dock floating in the
   * middle would otherwise inset from both sides and collapse the box.
   */
  const insetOf = useCallback((): Inset => {
    const wrap = wrapRef.current
    if (wrap === null) return { left: 0, top: 0, right: 0, bottom: 0 }
    const box = wrap.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return { left: 0, top: 0, right: 0, bottom: 0 }

    const inset = { left: 0, top: 0, right: 0, bottom: 0 }
    const pad = 20
    for (const el of document.querySelectorAll('[data-chrome][data-reserve]')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      const l = r.left - box.left
      const t = r.top - box.top
      const right = box.right - r.right
      const bottom = box.bottom - r.bottom
      // Attribute the element to the edge it is nearest.
      const nearest = Math.min(l, t, right, bottom)
      if (nearest === l) inset.left = Math.max(inset.left, r.right - box.left + pad)
      else if (nearest === right) inset.right = Math.max(inset.right, box.right - r.left + pad)
      else if (nearest === t) inset.top = Math.max(inset.top, r.bottom - box.top + pad)
      else inset.bottom = Math.max(inset.bottom, box.bottom - r.top + pad)
    }
    return inset
  }, [])

  const paint = useCallback(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return

    const box = measure()
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.floor(box.width * dpr))
    const h = Math.max(1, Math.floor(box.height * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }

    const result = draw({
      ctx,
      width: box.width,
      height: box.height,
      dpr,
      view: viewRef.current,
      nodes: props.nodes,
      edges: props.edges,
      positions: positionsRef.current,
      indexOf,
      selectedId: props.selectedId,
      hoverId: hoverRef.current,
      visible: props.visible,
      inWindow: props.inWindow,
      labelMode,
      reserved: reservedBoxes(),
      reducedMotion: props.reducedMotion,
    })
    labelStatsRef.current = result
  }, [
    measure,
    props.nodes,
    props.edges,
    props.selectedId,
    props.visible,
    props.inWindow,
    props.reducedMotion,
    indexOf,
    labelMode,
    reservedBoxes,
  ])

  /**
   * Ask for a repaint.
   *
   * `requestAnimationFrame` normally, with a timer as a backstop: a browser
   * stops serving animation frames to a window that is not being composited
   * — behind another window, or in a hidden pane — and a graph that silently
   * never draws is far worse than one that draws a few milliseconds late.
   * Found exactly that way: the canvas sat at its intrinsic 300×150 because
   * the only paint path was a frame that never arrived.
   */
  const scheduleDraw = useCallback(() => {
    if (frameRef.current !== null) return
    let fired = false
    const run = (): void => {
      if (fired) return
      fired = true
      frameRef.current = null
      paint()
    }
    frameRef.current = requestAnimationFrame(run)
    setTimeout(run, 120)
  }, [paint])

  /*
   * Size the backing store synchronously, before any frame.
   *
   * Dimensions are layout, not animation: doing this inside the frame meant
   * a throttled window kept a default-sized canvas.
   */
  useLayoutEffect(() => {
    paint()
  }, [size, paint])

  useEffect(() => {
    scheduleDraw()
  }, [scheduleDraw, size, props.selectedId, props.visible, props.inWindow, labelMode])

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    },
    [],
  )

  // --- view controls ----------------------------------------------------

  /**
   * Zoom about the canvas centre.
   *
   * Shared by the toolbar and the keyboard, so the two cannot drift apart:
   * they were separate arithmetic before the buttons existed.
   */
  const zoomBy = useCallback(
    (factor: number) => {
      userMovedRef.current = true
      const v = viewRef.current
      viewRef.current = { ...v, scale: Math.min(4, Math.max(0.03, v.scale * factor)) }
      scheduleDraw()
      forceRedraw((n) => n + 1)
    },
    [scheduleDraw],
  )

  /** Frame the whole graph, and hand automatic fitting back to the layout. */
  const fit = useCallback(() => {
    userMovedRef.current = false
    viewRef.current = fitView(positionsRef.current, measure().width, measure().height, insetOf())
    scheduleDraw()
    forceRedraw((n) => n + 1)
  }, [measure, scheduleDraw, insetOf])

  /**
   * Bring the selection into view, but only when it is actually hidden.
   *
   * Reframing on every selection would make the graph jump under the cursor,
   * which is why it is not done. But a node can sit behind the inspector or
   * just off the edge, and then selecting it — especially with Tab — appears
   * to do nothing at all. So: if the selected node's screen position falls
   * inside a piece of chrome or outside the canvas, pan the minimum needed to
   * put it in the middle of the free area. If it is already visible, nothing
   * moves.
   *
   * This pans only. Scale is untouched, so the user's zoom is never overridden.
   */
  const revealSelection = useCallback(() => {
    const id = props.selectedId
    if (id === null) return
    const index = indexOf.get(id)
    if (index === undefined) return

    const box = measure()
    if (box.width === 0 || box.height === 0) return
    const wx = positionsRef.current[index * 2]
    const wy = positionsRef.current[index * 2 + 1]
    if (wx === undefined || wy === undefined || !Number.isFinite(wx) || !Number.isFinite(wy)) return

    const [sx, sy] = toScreen(viewRef.current, box.width, box.height, wx, wy)
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return

    const chrome = reservedBoxes()
    const behind = chrome.some((b) => sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h)
    const margin = 40
    const offscreen = sx < margin || sy < margin || sx > box.width - margin || sy > box.height - margin
    if (!behind && !offscreen) return

    // The middle of what the chrome leaves free.
    const i = insetOf()
    const targetX = i.left + (box.width - i.left - i.right) / 2
    const targetY = i.top + (box.height - i.top - i.bottom) / 2
    const scale = viewRef.current.scale
    viewRef.current = {
      ...viewRef.current,
      x: viewRef.current.x - (targetX - sx) / scale,
      y: viewRef.current.y - (targetY - sy) / scale,
    }
    scheduleDraw()
  }, [props.selectedId, indexOf, measure, reservedBoxes, insetOf, scheduleDraw])

  useEffect(() => {
    revealSelection()
  }, [revealSelection])

  // --- pointer ----------------------------------------------------------
  const pointAt = (event: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = event.currentTarget.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const [sx, sy] = pointAt(event)
    const hit = hitTest(
      { view: viewRef.current, width: measure().width, height: measure().height, nodes: props.nodes, positions: positionsRef.current, indexOf, edges: props.edges },
      sx,
      sy,
    )
    event.currentTarget.setPointerCapture(event.pointerId)

    if (hit !== null) {
      props.onSelect(hit.id)
      const index = indexOf.get(hit.id)
      if (index !== undefined) {
        draggingRef.current = { id: hit.id, index }
        const [wx, wy] = toWorld(viewRef.current, measure().width, measure().height, sx, sy)
        workerRef.current?.postMessage({ type: 'pin', index, x: wx, y: wy, fixed: true })
      }
      return
    }

    props.onSelect(null)
    userMovedRef.current = true
    panRef.current = { sx, sy, vx: viewRef.current.x, vy: viewRef.current.y }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const [sx, sy] = pointAt(event)

    const drag = draggingRef.current
    if (drag !== null) {
      const [wx, wy] = toWorld(viewRef.current, measure().width, measure().height, sx, sy)
      // Move it locally too, so the node tracks the cursor without waiting
      // for the worker's next frame.
      positionsRef.current[drag.index * 2] = wx
      positionsRef.current[drag.index * 2 + 1] = wy
      workerRef.current?.postMessage({ type: 'pin', index: drag.index, x: wx, y: wy, fixed: true })
      scheduleDraw()
      return
    }

    const pan = panRef.current
    if (pan !== null) {
      viewRef.current = {
        ...viewRef.current,
        x: pan.vx - (sx - pan.sx) / viewRef.current.scale,
        y: pan.vy - (sy - pan.sy) / viewRef.current.scale,
      }
      scheduleDraw()
      return
    }

    const hit = hitTest(
      { view: viewRef.current, width: measure().width, height: measure().height, nodes: props.nodes, positions: positionsRef.current, indexOf, edges: props.edges },
      sx,
      sy,
    )
    const id = hit?.id ?? null
    if (id !== hoverRef.current) {
      hoverRef.current = id
      event.currentTarget.style.cursor = id === null ? 'grab' : 'pointer'
      scheduleDraw()
    }
  }

  const endPointer = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = draggingRef.current
    if (drag !== null) {
      // Released, but left where it was dropped: a layout the user arranged
      // should stay arranged.
      workerRef.current?.postMessage({
        type: 'pin',
        index: drag.index,
        x: positionsRef.current[drag.index * 2] ?? 0,
        y: positionsRef.current[drag.index * 2 + 1] ?? 0,
        fixed: true,
      })
    }
    draggingRef.current = null
    panRef.current = null
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* the capture may already be gone */
    }
  }

  const onWheel = (event: React.WheelEvent<HTMLCanvasElement>): void => {
    userMovedRef.current = true
    const rect = event.currentTarget.getBoundingClientRect()
    const sx = event.clientX - rect.left
    const sy = event.clientY - rect.top
    const before = toWorld(viewRef.current, measure().width, measure().height, sx, sy)

    const factor = Math.exp(-event.deltaY * 0.0014)
    const scale = Math.min(4, Math.max(0.03, viewRef.current.scale * factor))
    viewRef.current = { ...viewRef.current, scale }

    // Zoom about the cursor: the world point under it must not move.
    const after = toWorld(viewRef.current, measure().width, measure().height, sx, sy)
    viewRef.current = {
      scale,
      x: viewRef.current.x + (before[0] - after[0]),
      y: viewRef.current.y + (before[1] - after[1]),
    }
    scheduleDraw()
  }

  // --- keyboard ---------------------------------------------------------
  const onKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>): void => {
    const step = 60 / viewRef.current.scale
    const v = viewRef.current
    switch (event.key) {
      case 'ArrowLeft':
        viewRef.current = { ...v, x: v.x - step }
        break
      case 'ArrowRight':
        viewRef.current = { ...v, x: v.x + step }
        break
      case 'ArrowUp':
        viewRef.current = { ...v, y: v.y - step }
        break
      case 'ArrowDown':
        viewRef.current = { ...v, y: v.y + step }
        break
      case '+':
      case '=':
        event.preventDefault()
        zoomBy(1.2)
        return
      case '-':
      case '_':
        event.preventDefault()
        zoomBy(1 / 1.2)
        return
      case '0':
        event.preventDefault()
        fit()
        return
      case 'l':
      case 'L':
        event.preventDefault()
        setLabelMode((m) => NEXT_MODE[m])
        return
      case 'Tab': {
        // Step through nodes without a mouse.
        event.preventDefault()
        const order = props.nodes
        if (order.length === 0) break
        const at = order.findIndex((n) => n.id === props.selectedId)
        const next = order[(at + (event.shiftKey ? -1 : 1) + order.length) % order.length]
        if (next !== undefined) props.onSelect(next.id)
        break
      }
      case 'Escape':
        props.onSelect(null)
        break
      default:
        return
    }
    event.preventDefault()
    scheduleDraw()
    forceRedraw((n) => n + 1)
  }

  const drawn = props.edges.length - props.undrawable

  return (
    <div className="graph-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        className="graph-canvas"
        style={{ width: '100%', height: '100%' }}
        tabIndex={0}
        role="application"
        aria-label="Session knowledge graph. Arrow keys pan, plus and minus zoom, zero fits, L cycles labels, Tab selects the next node."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
      />

      {/*
       * Layout progress, stated rather than animated. A settling graph is
       * still moving, and saying so is cheaper than a spinner and more
       * informative than one.
       */}
      <div className="graph-status" data-chrome>
        <span>{props.nodes.length.toLocaleString()} nodes</span>
        <span>{drawn.toLocaleString()} drawn</span>
        <span>{props.status.settled ? 'layout settled' : `settling · ${props.status.ticks}`}</span>
        {/*
          Coverage, stated. At a few hundred nodes nearly everything that
          could be named is named; past that the canvas runs out of room and
          most events are anonymous dots. Saying so is the difference between
          a graph you can read and one you only think you can.
        */}
        {labelStats.labelCandidates > 0 && (
          <span
            className={labelStats.labels < Math.min(labelStats.labelCeiling, labelStats.labelCandidates) ? 'warn' : ''}
            title={`${labelStats.labels} of ${labelStats.labelCandidates} nodes are named; this view has room for about ${labelStats.labelCeiling}`}
          >
            {labelStats.labels} named
          </span>
        )}
      </div>

      <div className="graph-tools" data-chrome>
        <button type="button" className="icon sm" onClick={() => zoomBy(1.2)} aria-label="Zoom in" title="Zoom in">
          {Icon.zoomIn()}
        </button>
        <button
          type="button"
          className="icon sm"
          onClick={() => zoomBy(1 / 1.2)}
          aria-label="Zoom out"
          title="Zoom out"
        >
          {Icon.zoomOut()}
        </button>
        <button
          type="button"
          className="icon sm"
          onClick={fit}
          aria-label="Fit the whole graph"
          title="Fit the whole graph"
        >
          {Icon.fit()}
        </button>
        <button
          type="button"
          className="sm"
          onClick={() => setLabelMode(NEXT_MODE[labelMode])}
          title={MODE_ABOUT[labelMode]}
        >
          {Icon.tag()} labels: {labelMode}
        </button>
      </div>

      {/*
       * The legend sits on the picture it explains, and the rows that admit a
       * gap sit with the rows that describe the drawing. An omission filed
       * away in a panel is an omission most people never read.
       */}
      <div className="legend" data-chrome>
        <span className="legend-row">
          <Rule colour={OBSERVED_EDGE.colour} /> observed
        </span>
        <span className="legend-row">
          <Rule colour={INFERRED_EDGE.colour} dashed /> inferred
        </span>
        {props.undrawable > 0 && (
          <span className="legend-row bad">{props.undrawable} inferred, no basis — not drawn</span>
        )}
        {props.dangling > 0 && (
          <span className="legend-row warn">
            {count(props.dangling, 'edge')} {props.dangling === 1 ? 'names' : 'name'} a missing node
          </span>
        )}
      </div>

      <div className="graph-hint" data-chrome aria-hidden="true">
        drag to pan · scroll to zoom · <kbd>0</kbd> fit · <kbd>L</kbd> labels · <kbd>Tab</kbd> next ·{' '}
        <kbd>Esc</kbd> clear
      </div>
    </div>
  )
}

/** A legend rule, drawn the way the canvas draws that kind of relationship. */
function Rule({ colour, dashed = false }: { colour: string; dashed?: boolean }): JSX.Element {
  return (
    <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true" focusable="false">
      <path d="M0 4h18" stroke={colour} strokeWidth="1.5" strokeDasharray={dashed ? '3 3' : undefined} />
    </svg>
  )
}
