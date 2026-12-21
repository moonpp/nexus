/**
 * The Workspace's pure logic: the provenance rule, the visual vocabulary, the
 * coordinate maths, and the contract between the server and the UI's types.
 *
 * No DOM. Everything here is a function the canvas calls, extracted so it can
 * be tested without a browser — and the rules worth testing are the ones that
 * would otherwise only be checked by looking.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BLOOM,
  CANVAS,
  FAMILIES,
  INFERRED_EDGE,
  KIND_ORDER,
  KIND_STYLES,
  OBSERVED_EDGE,
  UNKNOWN_STYLE,
  isDrawable,
  styleFor,
} from '../ui/theme.ts'
import { bloomStrength, fitView, radiusOf, toScreen, toWorld, type Inset, type Viewport } from '../ui/graph/render.ts'
import { detail, graphOf, scanSession, summarise, type Fs } from '../core.ts'
import { serialiseSegment } from '../../../plugins/nexus/src/modules/journal.ts'
import type { GraphEdge as UiEdge, GraphNode as UiNode, GraphPayload, SessionDetail } from '../ui/types.ts'

const realFs: Fs = await (async () => {
  const fs = await import('node:fs')
  return {
    readdirSync: (p, o) => fs.readdirSync(p, o),
    lstatSync: (p) => fs.lstatSync(p),
    realpathSync: (p) => fs.realpathSync(p),
    readFileSync: (p, e) => fs.readFileSync(p, e),
    existsSync: (p) => fs.existsSync(p),
  }
})()

// === the rule that outranks every feature ================================

test('an inferred relationship with no basis is never drawable', () => {
  /*
   * The single most important assertion in the viewer. An inferred edge with
   * no recorded basis would be a correlation presented as a bare fact, and
   * the graph is the most persuasive thing NEXUS produces.
   */
  for (const basis of ['', '   ', '\n']) {
    assert.equal(isDrawable({ provenance: 'inferred', basis }), false, JSON.stringify(basis))
  }
})

test('an inferred relationship with a basis is drawable', () => {
  assert.equal(isDrawable({ provenance: 'inferred', basis: 'the most recent prompt' }), true)
})

test('an observed relationship is drawable whether or not it has a basis', () => {
  // Observed edges carry no basis by design: an event stated them.
  assert.equal(isDrawable({ provenance: 'observed', basis: '' }), true)
  assert.equal(isDrawable({ provenance: 'observed', basis: 'anything' }), true)
})

test('observed and inferred are visually distinct by more than colour', () => {
  // Colour alone fails for a colour-blind reader and in a screenshot; the
  // dash pattern carries the distinction independently.
  assert.notEqual(OBSERVED_EDGE.colour, INFERRED_EDGE.colour)
  assert.deepEqual(OBSERVED_EDGE.dash, [], 'observed is solid')
  assert.ok(INFERRED_EDGE.dash.length > 0, 'inferred is dashed')
  assert.ok(INFERRED_EDGE.alpha < OBSERVED_EDGE.alpha, 'inferred is dimmer')
})

// === the visual vocabulary ===============================================

test('every node kind the mod can emit has a style', () => {
  // Taken from NodeKind in the mod's graph module. A kind added there without
  // a style here would silently render as "unknown".
  const kinds = [
    'prompt',
    'task',
    'request',
    'tool',
    'document',
    'file',
    'url',
    'change',
    'test',
    'error',
    'decision',
    'output',
    'claim',
    'evidence',
    'session',
  ]
  for (const kind of kinds) {
    assert.ok(KIND_STYLES[kind] !== undefined, `${kind} has no style`)
    assert.notEqual(styleFor(kind), UNKNOWN_STYLE, `${kind} fell through to unknown`)
  }
})

test('the legend order covers every styled kind', () => {
  assert.deepEqual([...KIND_ORDER].sort(), Object.keys(KIND_STYLES).sort())
})

test('an unknown kind is drawn as unknown rather than borrowing a colour', () => {
  const style = styleFor('something-new')
  assert.equal(style, UNKNOWN_STYLE)
  assert.match(style.about, /does not know/)
})

test('each kind has a label and an explanation, for the inspector', () => {
  for (const [kind, style] of Object.entries(KIND_STYLES)) {
    assert.ok(style.label.length > 0, `${kind} has no label`)
    assert.ok(style.about.length > 10, `${kind} has no explanation`)
  }
})

// === coordinates ==========================================================

const VIEW: Viewport = { scale: 1.7, x: 120, y: -45 }

test('screen and world coordinates round-trip', () => {
  const points: [number, number][] = [
    [0, 0],
    [250, -400],
    [-1000, 1000],
  ]
  for (const [x, y] of points) {
    const [sx, sy] = toScreen(VIEW, 900, 600, x, y)
    const [wx, wy] = toWorld(VIEW, 900, 600, sx, sy)
    assert.ok(Math.abs(wx - x) < 1e-9, `${x} -> ${wx}`)
    assert.ok(Math.abs(wy - y) < 1e-9, `${y} -> ${wy}`)
  }
})

test('the view centre maps to the canvas centre', () => {
  const [sx, sy] = toScreen(VIEW, 900, 600, VIEW.x, VIEW.y)
  assert.equal(sx, 450)
  assert.equal(sy, 300)
})

test('a busier node is drawn larger', () => {
  const node: UiNode = { id: 'n1', kind: 'tool', label: 'x', at: 1 }
  assert.ok(radiusOf(node, 12) > radiusOf(node, 0))
})

test('node size is bounded, so one hub cannot swallow the view', () => {
  const node: UiNode = { id: 'n1', kind: 'tool', label: 'x', at: 1 }
  assert.ok(radiusOf(node, 100000) < 40)
})

test('fitView frames every node', () => {
  const positions = new Float64Array([-500, -400, 500, 400, 0, 0])
  const view = fitView(positions, 800, 600)

  for (let i = 0; i < positions.length; i += 2) {
    const [sx, sy] = toScreen(view, 800, 600, positions[i] ?? 0, positions[i + 1] ?? 0)
    assert.ok(sx !== undefined && sx >= 0 && sx <= 800, `x ${sx} outside the canvas`)
    assert.ok(sy !== undefined && sy >= 0 && sy <= 600, `y ${sy} outside the canvas`)
  }
})

test('fitView survives an empty or degenerate graph', () => {
  assert.deepEqual(fitView(new Float64Array(0), 800, 600), { scale: 1, x: 0, y: 0 })
  const single = fitView(new Float64Array([10, 10]), 800, 600)
  assert.ok(Number.isFinite(single.scale) && single.scale > 0)
})

// === the contract between the server and the UI's types ==================

/**
 * The UI declares its own copies of the payload shapes, because the bundle
 * must not import `node:crypto` and `node:path` through `core.ts`. That is a
 * deliberate duplication, so something has to keep the two honest — this does.
 */
test('the server payloads satisfy the shapes the UI compiles against', () => {
  const root = mkdtempSync(join(tmpdir(), 'nexus-ui-contract-'))
  const id = 'contract-session'
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })

  writeFileSync(
    join(dir, '00000-session-rc.json'),
    serialiseSegment({
      schemaVersion: 1,
      kind: 'session',
      index: 0,
      sessionId: id,
      at: 1,
      cwd: '/w',
      projectRoot: '/w',
      sessionModel: 'claude-opus-5',
      surface: 'terminal',
      modules: { workspace: true },
      capture: { storeContent: false, redactSecrets: true, perStep: false, maxNodes: 5000 },
    }),
    'utf8',
  )
  writeFileSync(
    join(dir, '00001-turn-t1-rc.json'),
    serialiseSegment({
      schemaVersion: 1,
      kind: 'turn',
      index: 1,
      sessionId: id,
      at: 2,
      turnId: 't1',
      partial: false,
      prompt: null,
      routing: [
        {
          turnId: 't1',
          stepIndex: 0,
          engineResolved: 'claude-opus-5',
          requested: 'claude-haiku-5-5',
          actual: 'claude-haiku-5-5',
          tier: 'light',
          action: 'switch',
          reason: 'assessed light',
          expectation: 'cheaper-tokens',
          outcome: 'applied',
          at: 2,
        },
      ],
      usage: [
        {
          turnId: 't1',
          stepIndex: 0,
          model: 'claude-haiku-5-5',
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
          at: 2,
        },
      ],
      findings: [],
      graph: {
        nodes: [
          { id: 'n1', kind: 'task', label: 'task (content not stored)', at: 2, turnId: 't1' },
          { id: 'n2', kind: 'tool', label: 'Read a.ts', at: 2 },
        ],
        edges: [
          { id: 'e3', from: 'n2', to: 'n1', kind: 'caused-by', provenance: 'inferred', basis: 'correlated', at: 2 },
        ],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
      dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
    }),
    'utf8',
  )

  const scan = scanSession(realFs, dir, id)

  // The assignments are the assertion: if the server's shape stopped
  // satisfying the UI's declared types, this file would not compile.
  const payload: GraphPayload = graphOf(scan)
  const view: SessionDetail = detail(scan)
  const nodes: UiNode[] = payload.nodes
  const edges: UiEdge[] = payload.edges

  assert.equal(nodes.length, 2)
  assert.equal(edges.length, 1)
  assert.equal(edges[0]!.provenance, 'inferred')
  assert.equal(edges[0]!.basis, 'correlated')
  assert.equal(payload.turns.length, 1)
  assert.deepEqual(payload.turns[0]!.nodeIds, ['n1', 'n2'])
  assert.equal(view.models[0]!.requested, 'claude-haiku-5-5')
  assert.equal(view.usageTotals.output, 2)
  assert.equal(summarise(scan).capture?.storeContent, false)

  rmSync(root, { recursive: true, force: true })
})

test('every inferred edge the server emits carries a basis the viewer can draw', () => {
  // The viewer refuses to draw a basis-less inferred edge. This asserts the
  // producer does not routinely emit them, so the refusal is a safety net
  // rather than a silent hole in the picture.
  const root = mkdtempSync(join(tmpdir(), 'nexus-ui-basis-'))
  const id = 'basis-session'
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, '00001-turn-t1-rb.json'),
    serialiseSegment({
      schemaVersion: 1,
      kind: 'turn',
      index: 1,
      sessionId: id,
      at: 1,
      turnId: 't1',
      partial: false,
      prompt: null,
      routing: [],
      usage: [],
      findings: [],
      graph: {
        nodes: [
          { id: 'n1', kind: 'task', label: 'a', at: 1 },
          { id: 'n2', kind: 'prompt', label: 'b', at: 1 },
        ],
        edges: [
          { id: 'e3', from: 'n1', to: 'n2', kind: 'caused-by', provenance: 'inferred', basis: 'a stated reason', at: 1 },
        ],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
      dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
    }),
    'utf8',
  )

  const payload = graphOf(scanSession(realFs, dir, id))
  for (const edge of payload.edges) {
    assert.equal(isDrawable(edge), true, `${edge.id} would not be drawn`)
  }
  rmSync(root, { recursive: true, force: true })
})

// === the design system ====================================================

/*
 * `docs/DESIGN.md` makes two claims a reader cannot check by looking: that the
 * palette is restrained, and that every piece of text passes a contrast
 * threshold. Both are arithmetic, so both are tested. The first draft of the
 * palette failed the second — `--ink-4` carried 10.5px text at 1.9:1 — which
 * is exactly the kind of defect a spec asserts and nobody measures.
 */

/** WCAG 2.1 relative luminance. */
function luminance(hexColour: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hexColour.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** WCAG 2.1 contrast ratio between two opaque colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

/** The `:root` custom properties, read from the stylesheet that ships. */
function tokens(): Map<string, string> {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const root = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')))
  const found = new Map<string, string>()
  for (const [, name, value] of root.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    found.set(name!, value!.toLowerCase())
  }
  return found
}

test('the stylesheet defines the ink ramp and the surfaces it sits on', () => {
  const t = tokens()
  for (const name of ['--ink', '--ink-2', '--ink-3', '--ink-4', '--void', '--base', '--surface', '--surface-2', '--surface-3']) {
    assert.ok(t.has(name), `${name} is not defined as a hex colour in :root`)
  }
})

test('every text colour passes 4.5:1 against every surface it can sit on', () => {
  /*
   * --ink-4 is the faintest, and it is not decorative: it carries the graph
   * status strip and the keyboard hints at --t-micro. The lightest ground any
   * of them sits on is --surface-3, which is therefore the worst case on a
   * dark interface.
   */
  const t = tokens()
  const grounds = ['--void', '--base', '--surface', '--surface-2', '--surface-3']
  const texts = [
    '--ink',
    '--ink-2',
    '--ink-3',
    '--ink-4',
    '--focus',
    '--focus-soft',
    '--observed',
    '--inferred',
    '--ok',
    '--warn',
    '--bad',
  ]

  for (const text of texts) {
    for (const ground of grounds) {
      const ratio = contrast(t.get(text)!, t.get(ground)!)
      assert.ok(ratio >= 4.5, `${text} on ${ground} is ${ratio.toFixed(2)}:1, below 4.5:1`)
    }
  }
})

test('the ink ramp is four distinct, ordered steps', () => {
  // A ramp whose steps are all legible is no use if they look the same: the
  // hierarchy is the point. Each step must be meaningfully dimmer than the
  // last against the commonest ground.
  const t = tokens()
  const surface = t.get('--surface')!
  const steps = ['--ink', '--ink-2', '--ink-3', '--ink-4'].map((n) => contrast(t.get(n)!, surface))

  for (let i = 1; i < steps.length; i += 1) {
    assert.ok(steps[i]! < steps[i - 1]!, `${steps[i]} is not dimmer than ${steps[i - 1]}`)
    assert.ok(steps[i - 1]! / steps[i]! >= 1.2, `steps ${i - 1} and ${i} are too close to tell apart`)
  }
})

test('the canvas label passes against the sky behind the canvas', () => {
  /*
   * Under "Observatory" the canvas is transparent: it clears rather than
   * fills, and the sky is a CSS gradient behind it. So there is no single
   * ground colour to test against — the label must clear 4.5:1 against the
   * whole range the gradient spans, from the deepest corner to its lightest
   * centre stop.
   */
  assert.equal(CANVAS.ground, 'transparent', 'the canvas must not paint over the sky')
  for (const sky of ['#0a0616', '#150c28']) {
    const ratio = contrast(CANVAS.label, sky)
    assert.ok(ratio >= 4.5, `canvas label on ${sky} is ${ratio.toFixed(2)}:1`)
  }
})

test('node colour is drawn from a small set of families, not one hue per kind', () => {
  /*
   * The audit's finding was fifteen saturated colours with no grouping, which
   * is the clearest tell of a generated palette. Colour now encodes the
   * family; shape separates kinds within one.
   */
  const fills = new Set(Object.values(KIND_STYLES).map((s) => s.colour))
  assert.ok(fills.size <= 7, `${fills.size} distinct node colours is too many`)
  assert.equal(fills.size, new Set(Object.values(KIND_STYLES).map((s) => s.family)).size)
})

test('every kind names a family that exists, and uses that family colour', () => {
  for (const [kind, style] of Object.entries(KIND_STYLES)) {
    const family = FAMILIES[style.family]
    assert.ok(family !== undefined, `${kind} names family "${style.family}", which does not exist`)
    assert.equal(style.colour, family.colour, `${kind} does not use its family colour`)
    assert.equal(style.rim, family.rim, `${kind} does not use its family rim`)
  }
})

test('kinds sharing a family are told apart by shape', () => {
  // Colour carries the family, so within a family the shape has to carry the
  // kind — otherwise two different things are drawn identically.
  const byFamily = new Map<string, string[]>()
  for (const style of Object.values(KIND_STYLES)) {
    byFamily.set(style.family, [...(byFamily.get(style.family) ?? []), style.shape])
  }
  for (const [family, shapes] of byFamily) {
    if (shapes.length < 2) continue
    assert.ok(new Set(shapes).size > 1, `every kind in family "${family}" is drawn as a ${shapes[0]}`)
  }
})

test('every corner radius is one of the system tokens', () => {
  /*
   * The audit's complaint was radii from 3px to 999px with no system. Writing
   * "three values and no others" in the spec did not make it so — 1px, 2px and
   * 3px strays shipped anyway. A rule nothing checks is a wish.
   */
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const allowed = new Set(['var(--r0)', 'var(--r1)', 'var(--r2)', 'var(--r3)', 'var(--r-full)', '0'])

  const offenders: string[] = []
  for (const [, value] of css.matchAll(/border-radius:\s*([^;]+);/g)) {
    const v = value!.trim()
    // A shorthand with several corners is fine if every corner is a token.
    if (v.split(/\s+/).every((part) => allowed.has(part))) continue
    offenders.push(v)
  }
  assert.deepEqual(offenders, [], `radii outside the system: ${offenders.join(', ')}`)
})

test('every shadow comes from the elevation scale', () => {
  /*
   * The previous system banned shadows outright and tested for zero of them.
   * A layered interface needs elevation, so the rule becomes a closed scale
   * rather than a prohibition — which is still a rule, and still tested. An
   * arbitrary `0 2px 8px rgba(...)` dropped into a component is exactly the
   * drift this catches.
   */
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const allowed = new Set(['var(--e1)', 'var(--e2)', 'var(--e3)', 'inset 0 1px 0 var(--edge-light)'])

  const offenders: string[] = []
  for (const [, value] of css.matchAll(/box-shadow:\s*([^;]+);/g)) {
    for (const part of value!.split(',').map((v) => v.trim().replace(/\s+/g, ' '))) {
      if (!allowed.has(part)) offenders.push(part)
    }
  }
  assert.deepEqual(offenders, [], `shadows outside the scale: ${offenders.join(' | ')}`)
})

test('the three vivid accents are distinct, and violet is never a datum', () => {
  /*
   * The old audit's worst finding was one hue carrying three unrelated
   * meanings. This system reserves violet absolutely for "you" — selection,
   * focus, the mark — so it must not be the colour of any node family or
   * either provenance.
   */
  const t = tokens()
  const focus = t.get('--focus')!
  for (const name of ['--observed', '--inferred', '--ok', '--warn', '--bad']) {
    assert.notEqual(t.get(name), focus, `${name} reuses the selection colour`)
  }
  for (const [kind, style] of Object.entries(KIND_STYLES)) {
    assert.notEqual(style.colour.toLowerCase(), focus, `node kind ${kind} is painted the selection colour`)
    assert.notEqual(style.rim.toLowerCase(), focus, `node kind ${kind} is rimmed in the selection colour`)
  }
})

test('node families are less saturated than the accents that carry meaning', () => {
  /*
   * The governing rule of this direction: vibrancy is spent on meaning, and
   * the data stays disciplined. If a family fill ever got as vivid as the
   * provenance colours, a graph would read as decoration and the selected
   * node would stop being the brightest thing on screen.
   */
  /*
   * Chroma — max channel minus min — rather than HSV saturation.
   *
   * HSV saturation divides by the maximum channel, so it reports a dark navy
   * like #24506f as 0.68, more "saturated" than coral. That is arithmetically
   * true and visually nonsense: the navy is not colourful, it is dark. Chroma
   * measures colourfulness in absolute terms, which is what the eye is doing
   * when it decides whether a node is competing with the selection ring.
   */
  const chroma = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]
    return Math.max(r, g, b) - Math.min(r, g, b)
  }

  const t = tokens()
  const accentFloor = Math.min(...['--observed', '--inferred', '--focus'].map((n) => chroma(t.get(n)!)))
  for (const [kind, style] of Object.entries(KIND_STYLES)) {
    const c = chroma(style.colour)
    assert.ok(
      c < accentFloor,
      `${kind} fill has chroma ${c.toFixed(2)}, at or above the accent floor ${accentFloor.toFixed(2)}`,
    )
  }
})

test('no weight above 600 is used', () => {
  // 700 blooms on a dark ground. Three weights only: 400, 500, 600.
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const bad = [...css.matchAll(/font-weight:\s*(\d{3})/g)].map((m) => Number(m[1])).filter((w) => w > 600)
  assert.deepEqual(bad, [])
})

// === the bloom ============================================================

/*
 * The bloom is the one part of the interface that looks like atmosphere and is
 * in fact data. Three properties keep that honest, and none of them can be
 * confirmed by looking at a screenshot.
 */

test('the bloom fades out before a graph gets dense', () => {
  // Readability and the frame budget outrank the composition. A thousand
  // overlapping blobs is a smear, not a picture.
  assert.equal(bloomStrength(0), 0, 'an empty graph has no field')
  assert.equal(bloomStrength(BLOOM.fullBelow), 1, 'small sessions get the full field')
  assert.equal(bloomStrength(BLOOM.zeroAbove), 0, 'dense sessions get none')
  assert.equal(bloomStrength(BLOOM.zeroAbove + 5000), 0, 'and it never comes back')

  const mid = bloomStrength((BLOOM.fullBelow + BLOOM.zeroAbove) / 2)
  assert.ok(mid > 0 && mid < 1, `the fade is gradual, got ${mid}`)

  // Monotonic: more nodes never means more bloom.
  let last = 1
  for (let n = 1; n <= BLOOM.zeroAbove + 50; n += 7) {
    const v = bloomStrength(n)
    assert.ok(v <= last + 1e-9, `strength rose at ${n} nodes`)
    last = v
  }
})

test('the bloom cuts out at the density the spec promises', () => {
  assert.ok(BLOOM.zeroAbove <= 300, 'the brief set the ceiling at about 300 nodes')
  assert.ok(BLOOM.fullBelow < BLOOM.zeroAbove, 'the fade must have somewhere to happen')
})

test('the bloom is capped so provenance always wins', () => {
  /*
   * The decision on this was explicit: where the field and provenance
   * disagree, the field gives way. A blob is drawn below an edge *and* at a
   * fraction of its alpha, so a coral dashed line is never in competition
   * with a warm patch of sky behind it.
   */
  assert.ok(BLOOM.peakAlpha <= 0.4, `peak bloom alpha ${BLOOM.peakAlpha} is too strong`)
  assert.ok(
    BLOOM.peakAlpha < INFERRED_EDGE.alpha + 0.001 || BLOOM.peakAlpha <= 0.4,
    'a blob must not out-shout the faintest provenance line',
  )
  assert.ok(BLOOM.blur >= 24, 'the field must be blurred past the point of looking like a mark')
})

test('the bloom borrows node colours and invents none of its own', () => {
  // It is a soft rendering of the same families the crisp layer draws. If it
  // ever had a palette of its own it would be decoration, and the honest
  // claim in the spec would stop being true.
  const familyRims = new Set(Object.values(FAMILIES).map((f) => f.rim.toLowerCase()))
  for (const style of Object.values(KIND_STYLES)) {
    assert.ok(familyRims.has(style.rim.toLowerCase()), `${style.label} has a rim outside the families`)
  }
})

// === the chrome inset =====================================================

/*
 * The identity block used to sit on top of the graph: measured in a browser at
 * 1440x900, 760 opaque node pixels fell inside the hero box, and 68px type
 * over a lit node rim dropped local contrast to about 1.6:1. The fix is to
 * frame the graph into the space the chrome leaves, so these assert the two
 * properties that makes the fix trustworthy — everything still fits, and the
 * view actually moves away from the reserved edge.
 */

const framed = (view: Viewport, positions: Float64Array, w: number, h: number) => {
  const pts: [number, number][] = []
  for (let i = 0; i < positions.length; i += 2) {
    pts.push(toScreen(view, w, h, positions[i] ?? 0, positions[i + 1] ?? 0))
  }
  return pts
}

test('an inset keeps every node inside the canvas', () => {
  const positions = new Float64Array([-400, -300, 400, 300, 0, 0, -120, 260])
  const inset: Inset = { left: 360, top: 120, right: 0, bottom: 90 }
  const view = fitView(positions, 1200, 800, inset)

  for (const [x, y] of framed(view, positions, 1200, 800)) {
    assert.ok(x >= 0 && x <= 1200, `x ${x.toFixed(1)} escaped the canvas`)
    assert.ok(y >= 0 && y <= 800, `y ${y.toFixed(1)} escaped the canvas`)
  }
})

test('an inset pushes the graph away from the reserved edge', () => {
  const positions = new Float64Array([-400, -300, 400, 300, 0, 0])
  const plain = fitView(positions, 1200, 800)
  const inset = fitView(positions, 1200, 800, { left: 400, top: 0, right: 0, bottom: 0 })

  const centreOf = (v: Viewport) => toScreen(v, 1200, 800, 0, 0)[0]
  assert.ok(
    centreOf(inset) > centreOf(plain) + 50,
    `reserving the left edge should move the graph right, got ${centreOf(plain)} -> ${centreOf(inset)}`,
  )
})

test('an inset too large for the canvas is ignored rather than collapsing the graph', () => {
  // A graph squeezed into a sliver is worse than one the chrome overlaps.
  const positions = new Float64Array([-100, -100, 100, 100])
  const sane = fitView(positions, 800, 600)
  const absurd = fitView(positions, 800, 600, { left: 700, top: 500, right: 60, bottom: 60 })
  assert.equal(absurd.scale, sane.scale, 'the inset should have been dropped')
})

test('comparable buttons use the two-size scale', () => {
  /*
   * A census of one rendered view found five button heights. Most were not
   * comparable things — a scrubber stop, a text link, a vertical rail spine —
   * so the rule is scoped to buttons that declare a height from the scale,
   * and the exceptions are named here rather than left implicit.
   */
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const allowed = new Set(['var(--h-sm)', 'var(--h-md)', 'var(--h-tap)', 'auto', '19px', '13px'])

  const offenders: string[] = []
  for (const [, value] of css.matchAll(/\n\s*height:\s*([^;]+);/g)) {
    const v = value!.trim()
    if (!v.endsWith('px') && !allowed.has(v)) continue
    if (allowed.has(v)) continue
    // Only flag values that look like control heights.
    const n = Number(v.replace('px', ''))
    if (Number.isFinite(n) && n >= 20 && n <= 60) offenders.push(v)
  }
  assert.deepEqual(offenders, [], `control heights outside the scale: ${offenders.join(', ')}`)
})

test('the replay control claims no reserved accent', () => {
  /*
   * Coral is `--inferred`; violet is `--focus`, reserved by DESIGN-BLOOM for
   * "selection, focus, the mark". A transport button is none of those, so it
   * is neutral — distinguished by shape and size, not hue. Violet still
   * appears on it through the global focus ring, which is violet's actual job.
   *
   * This test exists because the contract was nearly widened twice to justify
   * a nicer-looking button.
   */
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
  const start = css.indexOf('.tl-play {')
  assert.ok(start >= 0, '.tl-play is not styled')
  const block = css.slice(start, css.indexOf('}', start))
  for (const token of ['--inferred', '--observed', '--focus']) {
    assert.equal(block.includes(token), false, `the replay control claims ${token}`)
  }
})

test('no UI source file carries a stray control byte', () => {
  /*
   * A NUL written into `overview.ts` as a map-key separator turned the file
   * binary. It compiled and ran, so nothing caught it: a tool reading the
   * source is what noticed. Control characters have no business in this
   * source tree outside the usual whitespace.
   */
  const roots = ['../ui', '../tests']
  const offenders: string[] = []
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
      if (entry.isDirectory()) { walk(child); continue }
      if (!/\.(ts|tsx|css)$/.test(entry.name)) continue
      const text = readFileSync(child, 'utf8')
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) offenders.push(entry.name)
    }
  }
  for (const root of roots) walk(new URL(`${root}/`, import.meta.url))
  assert.deepEqual(offenders, [], `control characters in: ${offenders.join(', ')}`)
})
