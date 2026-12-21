/**
 * The inspector: everything the journal recorded about one selected node.
 *
 * Its job is to be complete and honest. Where the journal withheld something —
 * because content recording was off — it says so, rather than showing an empty
 * field that reads like "nothing happened".
 *
 * Inferred relationships are styled apart from observed ones here as well as
 * on the canvas, and always carry the basis the session recorded.
 */

import { EDGE_KIND_LABEL, styleFor } from '../theme.ts'
import { noun } from '../plural.ts'
import type { GraphEdge, GraphNode, SessionDetail } from '../types.ts'

function clock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toLocaleTimeString()
}

export interface InspectorProps {
  node: GraphNode | null
  nodes: GraphNode[]
  edges: GraphEdge[]
  detail: SessionDetail | null
  onSelect: (id: string) => void
}

export function Inspector({ node, nodes, edges, detail, onSelect }: InspectorProps): JSX.Element {
  if (node === null) {
    return (
      <div className="panel">
        {detail !== null && (
          <div className="stats">
            <div className="stat">
              <div className="n">{detail.counts.nodes.toLocaleString()}</div>
              <div className="k">{noun(detail.counts.nodes, 'node')}</div>
            </div>
            <div className="stat">
              <div className="n">{detail.turns.toLocaleString()}</div>
              <div className="k">{noun(detail.turns, 'turn')}</div>
            </div>
            <div className="stat observed">
              <div className="n">{detail.counts.observedEdges.toLocaleString()}</div>
              <div className="k">observed</div>
            </div>
            <div className="stat inferred">
              <div className="n">{detail.counts.inferredEdges.toLocaleString()}</div>
              <div className="k">inferred</div>
            </div>
          </div>
        )}
        <p className="fine">
          Select a node to see what the journal recorded about it — its relationships, when it
          happened, and for anything inferred, why NEXUS believed it.
        </p>
      </div>
    )
  }

  const style = styleFor(node.kind)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const outgoing = edges.filter((e) => e.from === node.id)
  const incoming = edges.filter((e) => e.to === node.id)
  const withheld = node.label.includes('(content not stored)')

  const relation = (edge: GraphEdge, otherId: string, direction: string) => {
    const other = byId.get(otherId)
    const inferred = edge.provenance === 'inferred'
    return (
      <li key={edge.id} className={`rel${inferred ? ' inferred' : ''}`}>
        <div className="rel-head">
          <span className={`prov ${edge.provenance}`}>{edge.provenance}</span>
          <span className="rel-kind">
            {direction} {EDGE_KIND_LABEL[edge.kind] ?? edge.kind}
          </span>
        </div>
        <div className="rel-other">
          <span className="badge">{styleFor(other?.kind ?? '').label}</span>
          {other === undefined ? (
            <span className="mono muted">{otherId} — not in the journal</span>
          ) : (
            <button type="button" className="quiet sm mono" onClick={() => onSelect(other.id)}>
              {other.label.length > 34 ? `…${other.label.slice(-33)}` : other.label}
            </button>
          )}
        </div>
        {inferred && (
          /*
           * An inferred relationship is never shown without the basis the
           * session recorded. The canvas refuses to draw one that has none;
           * here it is named as missing rather than quietly omitted.
           */
          <p className="basis">
            <b>basis</b> {edge.basis.trim() === '' ? '(none recorded — not to be trusted)' : edge.basis}
          </p>
        )}
      </li>
    )
  }

  return (
    <div className="panel">
      <div className="node-head">
        <span className="badge" style={{ color: style.rim, borderColor: style.rim }}>
          <span className="dot" style={{ background: style.colour }} />
          {style.label}
        </span>
        <span className="mono fine">{node.id}</span>
      </div>

      <p className="node-label">{node.label}</p>
      <p className="fine">{style.about}</p>

      {withheld && (
        <div className="note">
          The text is <strong>not in the journal</strong>. This session recorded metadata only, so
          what happened is known and what was said is not.
        </div>
      )}

      <dl className="kv">
        <dt>kind</dt>
        <dd className="mono">{node.kind}</dd>
        <dt>at</dt>
        <dd>{clock(node.at)}</dd>
        <dt>turn</dt>
        <dd className="mono">{node.turnId ?? '—'}</dd>
        <dt>links</dt>
        <dd>
          {outgoing.length} out · {incoming.length} in
        </dd>
      </dl>

      {node.data !== undefined && (
        <>
          <h3 className="label">Recorded payload</h3>
          <pre className="payload">{JSON.stringify(node.data, null, 2)}</pre>
        </>
      )}

      {outgoing.length > 0 && (
        <>
          <h3 className="label">Points at</h3>
          <ul className="rels">{outgoing.map((e) => relation(e, e.to, '→'))}</ul>
        </>
      )}

      {incoming.length > 0 && (
        <>
          <h3 className="label">Pointed at by</h3>
          <ul className="rels">{incoming.map((e) => relation(e, e.from, '←'))}</ul>
        </>
      )}

      {outgoing.length === 0 && incoming.length === 0 && (
        <p className="fine">No relationship to this node was recorded.</p>
      )}
    </div>
  )
}
