/**
 * The icon set: 16px line glyphs, drawn inline.
 *
 * No icon font and no package — nothing is fetched, which the page's own
 * Content-Security-Policy enforces anyway. 1.5px strokes on a 16-unit grid,
 * `currentColor` throughout, so an icon inherits the colour of whatever it
 * sits in and never needs a variant.
 *
 * Icons appear only where one replaces a word usefully. Everything else is a
 * word, because a label nobody has to learn is better than a glyph they do.
 */

interface IconProps {
  /** Decorative by default: the control around it carries the label. */
  title?: string
  size?: number
}

function Svg({ title, size = 16, children }: IconProps & { children: React.ReactNode }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={title === undefined}
      role={title === undefined ? undefined : 'img'}
      focusable="false"
    >
      {title !== undefined && <title>{title}</title>}
      {children}
    </svg>
  )
}

export const Icon = {
  play: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M5 3.5v9l7-4.5-7-4.5Z" fill="currentColor" stroke="none" />
    </Svg>
  ),
  pause: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M5.5 3.5v9M10.5 3.5v9" />
    </Svg>
  ),
  prev: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M10 3.5 5.5 8l4.5 4.5" />
    </Svg>
  ),
  next: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="m6 3.5 4.5 4.5L6 12.5" />
    </Svg>
  ),
  fit: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M3 6V3h3M13 6V3h-3M3 10v3h3M13 10v3h-3" />
    </Svg>
  ),
  zoomIn: (p: IconProps = {}) => (
    <Svg {...p}>
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3 3M7 5.5v3M5.5 7h3" />
    </Svg>
  ),
  zoomOut: (p: IconProps = {}) => (
    <Svg {...p}>
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3 3M5.5 7h3" />
    </Svg>
  ),
  tag: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M7.5 2.5h-5v5l6 6 5-5-6-6Z" />
      <circle cx="5" cy="5" r="0.9" fill="currentColor" stroke="none" />
    </Svg>
  ),
  search: (p: IconProps = {}) => (
    <Svg {...p}>
      <circle cx="7" cy="7" r="4" />
      <path d="m10 10 3 3" />
    </Svg>
  ),
  close: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </Svg>
  ),
  refresh: (p: IconProps = {}) => (
    <Svg {...p}>
      <path d="M13 8a5 5 0 1 1-1.6-3.7" />
      <path d="M13 2.5V5h-2.5" />
    </Svg>
  ),
}

/**
 * A node's mark, at swatch size.
 *
 * The filter list used a plain square for every kind, which was fine while
 * colour was the only signal. It stopped being fine when shape was made to
 * carry the kind within a family: a square swatch cannot tell a model request
 * (pill) from a routing decision (diamond), so the one list that enumerates
 * the kinds was the one place the vocabulary could not be learnt.
 *
 * Drawn from the same `shape` the canvas uses, so the two cannot drift.
 */
export function Glyph({
  shape,
  colour,
  rim,
  size = 12,
}: {
  shape: string
  colour: string
  rim: string
  size?: number
}): JSX.Element {
  const c = size / 2
  const r = size / 2 - 1.2

  const path = (): JSX.Element => {
    switch (shape) {
      case 'diamond':
        return <polygon points={`${c},${c - r} ${c + r},${c} ${c},${c + r} ${c - r},${c}`} />
      case 'triangle':
        return (
          <polygon points={`${c},${c - r} ${c + r * 0.92},${c + r * 0.72} ${c - r * 0.92},${c + r * 0.72}`} />
        )
      case 'hexagon': {
        const points = Array.from({ length: 6 }, (_, i) => {
          const a = (Math.PI / 3) * i - Math.PI / 2
          return `${(c + Math.cos(a) * r).toFixed(2)},${(c + Math.sin(a) * r).toFixed(2)}`
        })
        return <polygon points={points.join(' ')} />
      }
      case 'pill':
        return <rect x={c - r} y={c - r * 0.6} width={r * 2} height={r * 1.2} rx={r * 0.6} />
      case 'rounded':
        return <rect x={c - r * 0.9} y={c - r * 0.9} width={r * 1.8} height={r * 1.8} rx={r * 0.32} />
      default:
        return <circle cx={c} cy={c} r={r} />
    }
  }

  return (
    <svg
      className="glyph"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill={colour}
      stroke={rim}
      strokeWidth="1"
      aria-hidden="true"
      focusable="false"
    >
      {path()}
    </svg>
  )
}

/**
 * The brand mark: three linked nodes.
 *
 * A graph, drawn the way the product draws graphs — two solid relationships
 * and one dashed, which is the distinction the whole thing rests on.
 */
export function Mark({ size = 20 }: { size?: number }): JSX.Element {
  return (
    <svg
      className="mark"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5.5 6.5 14 5m-8.5 1.5L10 14.5" stroke="currentColor" strokeWidth="1.3" opacity="0.85" />
      <path d="M14 5l-4 9.5" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2 2" opacity="0.5" />
      <circle cx="5.5" cy="6.5" r="2.1" fill="currentColor" />
      <circle cx="14" cy="5" r="1.6" fill="currentColor" opacity="0.8" />
      <circle cx="10" cy="14.5" r="1.6" fill="currentColor" opacity="0.8" />
    </svg>
  )
}
