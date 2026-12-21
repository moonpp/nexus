/**
 * The side panels: sessions, filters, analytics, and the integrity report.
 *
 * `Integrity` is the one that matters most — it is where the interface says
 * what the journal could *not* tell you. It gets a persistent flag in the tab
 * strip so an incomplete reconstruction is visible even when its tab is
 * closed: absence is information, and hiding it behind a tab would be the
 * quiet kind of dishonesty this product exists to avoid.
 */

import { KIND_ORDER, styleFor } from '../theme.ts'
import { Glyph, Icon } from '../Icons.tsx'
import { count } from '../plural.ts'
import { NO_FILTERS, isFiltered } from './filters-model.ts'
import type { Filters } from './filters-model.ts'
import type { SessionDetail, SessionSummary } from '../types.ts'

// --- what the journal could not vouch for --------------------------------

/** How serious a session's problems are, for the tab flag and the border. */
export function integrityLevel(detail: SessionDetail | null): 'ok' | 'warn' | 'bad' {
  if (detail === null) return 'ok'
  const { warnings, rejected, skipped } = detail.problems
  if (rejected.length > 0 || skipped.length > 0) return 'bad'
  return warnings.length > 0 ? 'warn' : 'ok'
}

export function Integrity({ detail }: { detail: SessionDetail }): JSX.Element {
  const { warnings, rejected, skipped } = detail.problems
  const level = integrityLevel(detail)

  if (level === 'ok') {
    return (
      <div className="panel">
        <div className="integrity">
          <h3>Nothing is known to be missing</h3>
          <p className="fine">
            Every segment parsed, the session has a start and an end record, and every relationship
            resolves to nodes that are present.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="panel">
      <div className={`integrity ${level}`}>
        <h3>This reconstruction is incomplete</h3>
        <ul>
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
          {rejected.map((r) => (
            <li key={r.name}>
              <strong>segment refused</strong> — {r.name}: {r.reason}
            </li>
          ))}
          {skipped.map((s) => (
            <li key={s.name}>
              <strong>file not read</strong> — {s.name}: {s.reason}
            </li>
          ))}
        </ul>
        <p className="fine">
          Nothing has been filled in to cover these gaps. Every count shown reflects only what the
          journal actually contained.
        </p>
      </div>
    </div>
  )
}

// --- filters --------------------------------------------------------------

/*
 * Defined in `filters-model.ts` so the reconciliation rule can be unit tested
 * — the test runner strips types but will not transform JSX. Re-exported here
 * because every existing import expects to find them in this module.
 */
export {
  NO_FILTERS,
  isFiltered,
  reconcileFilters,
  type Filters,
} from './filters-model.ts'

export function FilterPanel({
  filters,
  onChange,
  detail,
}: {
  filters: Filters
  onChange: (next: Filters) => void
  detail: SessionDetail
}): JSX.Element {
  const models = [...new Set(detail.models.map((m) => m.actual ?? m.engineResolved))].sort()
  const present = KIND_ORDER.filter((k) => (detail.nodesByKind[k] ?? 0) > 0)

  return (
    <div className="panel">
      <label className="field">
        <span>Search labels</span>
        <input
          type="search"
          value={filters.query}
          placeholder="file, tool, model…"
          onChange={(e) => onChange({ ...filters, query: e.target.value })}
        />
      </label>

      <label className="field">
        <span>Relationship</span>
        <select
          value={filters.provenance}
          onChange={(e) => onChange({ ...filters, provenance: e.target.value as Filters['provenance'] })}
        >
          <option value="all">observed and inferred</option>
          <option value="observed">observed only</option>
          <option value="inferred">inferred only</option>
        </select>
      </label>

      {models.length > 0 && (
        <label className="field">
          <span>Model</span>
          <select value={filters.model} onChange={(e) => onChange({ ...filters, model: e.target.value })}>
            <option value="">any model</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      )}

      <fieldset className="kinds">
        <legend className="label">Node types</legend>
        {present.map((kind) => {
          const style = styleFor(kind)
          const on = filters.kinds.size === 0 || filters.kinds.has(kind)
          return (
            <label key={kind} className={`kind${on ? '' : ' off'}`}>
              <input
                type="checkbox"
                checked={on}
                onChange={() => {
                  const next = new Set(filters.kinds.size === 0 ? present : filters.kinds)
                  if (next.has(kind)) next.delete(kind)
                  else next.add(kind)
                  onChange({ ...filters, kinds: next.size === present.length ? new Set() : next })
                }}
              />
              <Glyph shape={style.shape} colour={style.colour} rim={style.rim} />
              <span className="kind-name">{style.label}</span>
              <span className="kind-count">{detail.nodesByKind[kind]}</span>
            </label>
          )
        })}
      </fieldset>

      {isFiltered(filters) && (
        <>
          <button type="button" className="sm" onClick={() => onChange({ ...NO_FILTERS, kinds: new Set() })}>
            {Icon.close()} clear filters
          </button>
          <p className="fine" style={{ marginTop: 'var(--s2)' }}>
            Filtered nodes are <strong>dimmed, not removed</strong>, so the shape of the whole
            session stays visible.
          </p>
        </>
      )}
    </div>
  )
}

// --- analytics ------------------------------------------------------------

export function Analytics({ detail }: { detail: SessionDetail }): JSX.Element {
  const n = (v: number): string => v.toLocaleString()

  return (
    <div className="panel">
      <h3 className="label">Model routing</h3>
      {detail.models.length === 0 ? (
        <p className="fine">No routing decision was recorded for this session.</p>
      ) : (
        /*
         * Steps, not a table.
         *
         * This was five columns — turn, step, resolved, asked, answered —
         * three of which hold a full model id. In a 21rem rail that came to
         * 352px of table in a 285px panel, so it scrolled sideways and the
         * answered column was cut off mid-word. A reader should not have to
         * drag a panel to find out which model actually replied.
         *
         * The three facts stay separate, because conflating them is the
         * dishonesty this panel exists to avoid — they are simply stacked
         * rather than set side by side. The turn id moves to a heading over
         * its steps instead of repeating down a column.
         */
        <ol className="routes">
          {detail.models.map((m, i) => {
            const newTurn = i === 0 || detail.models[i - 1]!.turnId !== m.turnId
            return (
              <li className="route" key={`${m.turnId}:${m.stepIndex}`}>
                {newTurn && <p className="route-turn mono">turn {m.turnId.slice(0, 8)}</p>}
                <div className="route-head">
                  <span className="route-step">step {m.stepIndex}</span>
                  <span className="mono">{m.engineResolved}</span>
                </div>
                <dl className="route-kv">
                  <dt>asked for</dt>
                  <dd className={m.requested === null ? 'muted' : 'mono'}>
                    {m.requested ?? 'nothing · kept'}
                  </dd>
                  <dt>answered by</dt>
                  <dd className={m.actual === null ? 'muted' : 'mono'}>
                    {m.actual ?? 'not reported'}
                  </dd>
                </dl>
              </li>
            )
          })}
        </ol>
      )}
      <p className="fine" style={{ marginTop: 'var(--s2)' }}>
        Recorded separately on purpose: a request is not an outcome, and the model that replied is
        the only one that billed. <em>nothing · kept</em> means NEXUS asked for no change, so the
        step ran on the model the engine had already resolved.
      </p>

      <h3 className="label">Token usage</h3>
      {detail.usage.length === 0 ? (
        <p className="fine">No usage was recorded for this session.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>model</th>
                <th className="num">req</th>
                <th className="num">in</th>
                <th className="num">out</th>
                <th className="num">cache r</th>
              </tr>
            </thead>
            <tbody>
              {detail.usage.map((u) => (
                <tr key={u.model}>
                  <td className="mono">{u.model}</td>
                  <td className="num">{n(u.requests)}</td>
                  <td className="num">{n(u.input)}</td>
                  <td className="num">{n(u.output)}</td>
                  <td className="num">{n(u.cacheRead)}</td>
                </tr>
              ))}
              <tr className="total">
                <td>total</td>
                <td className="num">{n(detail.usageTotals.requests)}</td>
                <td className="num">{n(detail.usageTotals.input)}</td>
                <td className="num">{n(detail.usageTotals.output)}</td>
                <td className="num">{n(detail.usageTotals.cacheRead)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      <p className="fine" style={{ marginTop: 'var(--s2)' }}>
        As the API reported it. No cost is shown: that depends on a plan NEXUS does not know.
      </p>

      {detail.tools.length > 0 && (
        <>
          <h3 className="label">Tools</h3>
          <ul className="bars">
            {detail.tools.slice(0, 10).map((t) => (
              <li key={t.name}>
                <span className="bar-label">{t.name}</span>
                <span className="bar">
                  <span
                    className="bar-fill"
                    style={{ width: `${Math.max(5, (t.calls / detail.tools[0]!.calls) * 100)}%` }}
                  />
                </span>
                <span className="num">{t.calls}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {detail.files.length > 0 && (
        <>
          <h3 className="label">Files</h3>
          <ul className="bars">
            {detail.files.slice(0, 10).map((f) => (
              <li key={f.label}>
                <span className="bar-label">{f.label}</span>
                <span className="bar">
                  <span
                    className="bar-fill"
                    style={{ width: `${Math.max(5, (f.references / detail.files[0]!.references || 1) * 100)}%` }}
                  />
                </span>
                <span className="num">{f.references}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

// --- the session list -----------------------------------------------------

/** A status badge: a hue *and* a word, so colour is never the only signal. */
function statusBadge(s: SessionSummary): JSX.Element {
  const level = s.status === 'ended' && s.complete ? 'ok' : s.status === 'cut-off' ? 'warn' : 'bad'
  const word = s.status === 'ended' && !s.complete ? 'gaps' : s.status
  return (
    <span className={`badge ${level}`}>
      <span className="dot" />
      {word}
    </span>
  )
}

function dayOf(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'Undated'
  const d = new Date(ms)
  const today = new Date()
  const yesterday = new Date(today.getTime() - 86_400_000)
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString()
  if (same(d, today)) return 'Today'
  if (same(d, yesterday)) return 'Yesterday'
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function SessionList({
  sessions,
  selected,
  onSelect,
}: {
  sessions: SessionSummary[]
  selected: string | null
  onSelect: (id: string) => void
}): JSX.Element {
  if (sessions.length === 0) {
    return <p className="fine">No sessions match.</p>
  }

  // Grouped by day: twenty undifferentiated rows was the audit's complaint.
  const groups: { day: string; items: SessionSummary[] }[] = []
  for (const s of sessions) {
    const day = dayOf(s.startedAt ?? s.endedAt)
    const last = groups[groups.length - 1]
    if (last !== undefined && last.day === day) last.items.push(s)
    else groups.push({ day, items: [s] })
  }

  return (
    <>
      {groups.map((group) => (
        <div className="day-group" key={group.day}>
          <div className="day-label label">{group.day}</div>
          <ul className="sessions">
            {group.items.map((s) => (
              <li key={s.id}>
                <button type="button" aria-current={s.id === selected} onClick={() => onSelect(s.id)}>
                  <span className="s-row">
                    <span className="s-id">{s.id.slice(0, 8)}</span>
                    {statusBadge(s)}
                  </span>
                  <span className="s-meta">
                    {count(s.turns, 'turn')} · {count(s.counts.nodes, 'node')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  )
}
