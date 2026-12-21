/**
 * The Workspace's visual vocabulary. See `docs/DESIGN.md`.
 *
 * One place decides what a node kind looks like, so the canvas, the legend,
 * the inspector and the filter list cannot drift apart.
 *
 * ## Two rules this file exists to enforce
 *
 * **Colour carries meaning or it is not used.** Fifteen node kinds share six
 * muted families; shape carries the rest. The brass accent is for selection
 * and focus only and never appears as data.
 *
 * **Observed and inferred must never look alike.** Observed is a cool neutral
 * solid line; inferred is warm, dashed and dimmer. Hue *and* dash, so the
 * distinction survives greyscale and colour-vision deficiency — a reader who
 * cannot tell a stated fact from a correlation is worse off than one reading
 * plain text.
 */

export interface KindStyle {
  /** Muted family fill. */
  colour: string
  /** A slightly lighter rim, so a node reads against the ground at any zoom. */
  rim: string
  /** Shape carries category where colour is shared across a family. */
  shape: 'circle' | 'rounded' | 'diamond' | 'hexagon' | 'pill' | 'triangle'
  /** The family this kind belongs to, for the legend. */
  family: string
  label: string
  about: string
}

/** The six families. Every value sits between 35% and 55% saturation. */
export const FAMILIES: Record<string, { colour: string; rim: string; label: string }> = {
  session: { colour: '#4b4578', rim: '#a79fd8', label: 'Session' },
  input: { colour: '#2a5285', rim: '#7ab4f0', label: 'Input' },
  model: { colour: '#6b2a86', rim: '#cf8ae8', label: 'Model' },
  action: { colour: '#10695e', rim: '#4fd8c4', label: 'Action' },
  source: { colour: '#4e6b1f', rim: '#a9cc68', label: 'Source' },
  outcome: { colour: '#3a4580', rim: '#96a2e4', label: 'Outcome' },
  problem: { colour: '#8a2f3a', rim: '#f08a90', label: 'Problem' },
}

function of(family: string, shape: KindStyle['shape'], label: string, about: string): KindStyle {
  const f = FAMILIES[family]!
  return { colour: f.colour, rim: f.rim, shape, family, label, about }
}

/*
 * Colour names the family; shape names the kind *within* that family.
 *
 * Both halves are load-bearing, and the first draft only had the first: three
 * of the six multi-kind families drew every member identically, so a file, a
 * URL and a fetched document were the same olive rounded square. A test now
 * asserts that no two kinds sharing a family share a shape — the spec claimed
 * shape carried most of the load, and it was not true.
 *
 * Shape repeats *across* families on purpose. A reader learns seven colours,
 * not forty-two marks; the exact kind is on the label and in the inspector.
 */
export const KIND_STYLES: Record<string, KindStyle> = {
  session: of('session', 'hexagon', 'Session', 'The session itself: the root of everything below.'),

  prompt: of('input', 'rounded', 'Prompt', 'A prompt you submitted. Text is withheld when content recording is off.'),
  task: of('input', 'pill', 'Turn', 'One turn of the conversation.'),

  request: of('model', 'pill', 'Model request', 'One step sent to a model, with the model it was sent to.'),
  decision: of('model', 'diamond', 'Routing decision', 'A decision NEXUS made about which model to ask.'),

  tool: of('action', 'circle', 'Tool call', 'A tool Claude Code invoked, with its target.'),
  change: of('action', 'triangle', 'Change', 'A file the session modified.'),
  test: of('action', 'hexagon', 'Test run', 'An observed test run, and whether it errored.'),

  file: of('source', 'rounded', 'File', 'A file the session read or wrote.'),
  url: of('source', 'pill', 'URL', 'A web address the session fetched.'),
  document: of('source', 'circle', 'Document', 'Fetched content. Withheld when content recording is off.'),

  output: of('outcome', 'rounded', 'Answer', "The turn's answer. Text is withheld when content recording is off."),
  claim: of('outcome', 'diamond', 'Claim', 'A factual claim the verifier extracted from an answer.'),
  evidence: of('outcome', 'circle', 'Evidence', 'Something the session read, supporting or contradicting a claim.'),

  error: of('problem', 'triangle', 'Error', 'A failed or refused call. Names the tool, not its output.'),
}

export const UNKNOWN_STYLE: KindStyle = {
  colour: '#352c4e',
  rim: '#8e83b4',
  shape: 'circle',
  family: 'unknown',
  label: 'Unknown kind',
  about: 'A node kind this viewer does not know. Shown as-is rather than guessed at.',
}

export function styleFor(kind: string): KindStyle {
  return KIND_STYLES[kind] ?? UNKNOWN_STYLE
}

/** The kinds, grouped by family, for a legend and a filter list. */
export const KIND_ORDER: string[] = [
  'session',
  'prompt',
  'task',
  'request',
  'decision',
  'tool',
  'change',
  'test',
  'file',
  'url',
  'document',
  'output',
  'claim',
  'evidence',
  'error',
]

/**
 * The bloom: the graph's own density, drawn softly.
 *
 * This is the one piece of the interface that looks like atmosphere and is in
 * fact data. The field is seeded from the **same node positions** the crisp
 * layer draws, tinted by the same family colours, blurred hard and composited
 * underneath. Nothing is invented: move a node and the bloom moves with it.
 *
 * Three rules keep it honest, and each is asserted by test:
 *
 * 1. **Provenance always wins.** The field is capped well below the chroma and
 *    alpha of an edge, and edges are drawn above it. If a warm bloom ever made
 *    an inferred relationship ambiguous, the bloom is what gives way.
 * 2. **It fades at scale.** Past `fullBelow` nodes it weakens, and past
 *    `zeroAbove` it is not drawn at all — a thousand overlapping blobs is a
 *    smear, not a picture, and the frame budget belongs to the marks.
 * 3. **It is never the only signal.** Nothing is encoded in the bloom that is
 *    not also stated by a node, an edge, or a figure.
 */
export const BLOOM = {
  /** At or below this many nodes the field is at full strength. */
  fullBelow: 120,
  /** At or above this many nodes it is not drawn: readability wins. */
  zeroAbove: 300,
  /** Peak alpha of one blob before blurring. Capped so an edge always reads. */
  peakAlpha: 0.34,
  /** Blur applied when the field is composited, in screen pixels. */
  blur: 46,
  /** The field is rendered at 1/N scale — cheap, and blur wants it soft. */
  downscale: 4,
}

// --- edges ---------------------------------------------------------------

export interface EdgeStyle {
  colour: string
  width: number
  /** Empty for a solid line. */
  dash: number[]
  alpha: number
}

/**
 * Observed and inferred, deliberately far apart.
 *
 * Cool neutral solid against warm brass dashed. Edges are context, not the
 * subject: both are thin and low-alpha so nodes carry the composition. In the
 * previous design the edges were the most saturated thing on the canvas, which
 * inverted the visual weight.
 */
export const OBSERVED_EDGE: EdgeStyle = { colour: '#4ff0e4', width: 1, dash: [], alpha: 0.5 }
export const INFERRED_EDGE: EdgeStyle = { colour: '#ff9a6b', width: 1, dash: [4, 4], alpha: 0.42 }

/**
 * An inferred edge with no recorded basis is never drawn.
 *
 * It would be a correlation presented as a bare fact, which is the one thing
 * the graph must not do. The count is surfaced in the legend instead.
 */
export function isDrawable(edge: { provenance: string; basis: string }): boolean {
  if (edge.provenance !== 'inferred') return true
  return typeof edge.basis === 'string' && edge.basis.trim() !== ''
}

export const EDGE_KIND_LABEL: Record<string, string> = {
  'caused-by': 'caused by',
  'reads-from': 'reads from',
  'depends-on': 'depends on',
  'generated-by': 'generated by',
  modifies: 'modifies',
  references: 'references',
  supports: 'supports',
  contradicts: 'contradicts',
}

/** Canvas ink, kept here so the renderer and the stylesheet agree. */
export const CANVAS = {
  /*
   * The canvas paints no flat ground. The sky is a CSS layer behind it and the
   * bloom (below) is drawn into the canvas from the data, so a gradient never
   * tints a node: the field is composited first, the marks land on top at full
   * opacity.
   */
  ground: 'transparent',
  label: '#f0ecff',
  labelPlate: 'rgba(10, 6, 22, 0.84)',
  selection: '#b98cff',
}
