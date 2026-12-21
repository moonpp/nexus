/**
 * The Neural Workspace. See `docs/DESIGN-OBSERVATORY.md`.
 *
 * ## What changed structurally
 *
 * The previous version was a three-column grid: sessions rail, graph, tabbed
 * rail. That is the shape of every admin tool ever built, and it made the
 * graph a cell in a layout rather than the subject.
 *
 * There is no grid here. The canvas is the page — full bleed, edge to edge —
 * and everything else floats above it:
 *
 * - a **HUD** that sits directly on the sky with no plate of its own,
 * - a **session dock** that floats and collapses to a spine,
 * - a **replay dock** detached from every edge,
 * - and a **contextual surface** on the right that *does not exist* until you
 *   select a node or summon an instrument.
 *
 * That last one is the important one. The old right rail was always present,
 * always full, always competing. Now a screen with nothing selected is
 * deliberately lopsided — open sky on the right — which is what makes the
 * graph read as the subject.
 *
 * Two commitments are unchanged and outrank every visual decision. Nothing is
 * fabricated: what is shown came from a journal segment, and what the journal
 * could not vouch for is stated rather than smoothed over. And an inferred
 * relationship never looks like an observed one — not on the canvas, not in
 * the inspector, not in a count.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { GraphCanvas } from './graph/GraphCanvas.tsx'
import { Activity } from './panels/Activity.tsx'
import { Structure } from './panels/Structure.tsx'
import { eventsInTurn } from './graph/overview.ts'
import { Inspector } from './panels/Inspector.tsx'
import { Timeline } from './panels/Timeline.tsx'
import {
  Analytics,
  FilterPanel,
  Integrity,
  NO_FILTERS,
  SessionList,
  integrityLevel,
  isFiltered,
  reconcileFilters,
  type Filters,
} from './panels/Panels.tsx'
import { Icon, Mark } from './Icons.tsx'
import { count } from './plural.ts'
import { Unauthenticated, api, signIn, subscribe, type SegmentEvent } from './api.ts'
import { INFERRED_EDGE, OBSERVED_EDGE, isDrawable } from './theme.ts'
import type { GraphPayload, Meta, SessionDetail, SessionSummary } from './types.ts'

/** What the right-hand surface is showing, or nothing at all. */
type Instrument = 'analytics' | 'filters' | 'integrity' | null

/**
 * Which view owns the middle of the screen.
 *
 * The graph canvas stays mounted in both. Unmounting it would throw away the
 * force layout and the pan/zoom the user arrived at, so switching to Activity
 * and back would silently reset the graph — exactly the context this workflow
 * is supposed to preserve. Activity covers it instead.
 */
type View = 'graph' | 'structure' | 'activity'

export function App(): JSX.Element {
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [meta, setMeta] = useState<Meta | null>(null)
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const [selectedSession, setSelectedSession] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionDetail | null>(null)
  const [graph, setGraph] = useState<GraphPayload | null>(null)
  const [loadingSession, setLoadingSession] = useState(false)
  const [selectedNode, setSelectedNode] = useState<string | null>(null)
  const [filters, setFilters] = useState<Filters>(NO_FILTERS)
  const [turnAt, setTurnAt] = useState(-1)
  const [playing, setPlaying] = useState(false)
  const [connection, setConnection] = useState<'connecting' | 'open' | 'error'>('connecting')
  const [feed, setFeed] = useState<{ at: number; text: string }[]>([])
  const [status, setStatus] = useState({ ticks: 0, settled: false })
  const [error, setError] = useState<string | null>(null)
  const [instrument, setInstrument] = useState<Instrument>(null)
  const [view, setView] = useState<View>('graph')
  /**
   * The turn drilled into from the structural overview, if any.
   *
   * Drill-down narrows rather than replaces: it intersects with the filter to
   * produce `visible`, so the rest of the session is set back exactly the way
   * a filter sets it back — still listed, still counted, still reachable.
   */
  const [turnFocus, setTurnFocus] = useState<string | null>(null)
  /*
   * Stable identities: Activity memoises its rows, and an inline arrow here
   * would hand every row a new prop on each render and defeat it entirely.
   */
  /**
   * Move the replay stop, recording which turn it landed on.
   *
   * Kept referentially stable (it reads the graph through a ref) because
   * Activity memoises its turn groups on this prop.
   */
  const seekTo = useCallback((at: number) => {
    setTurnAt(at)
    stopTurnIdRef.current = at < 0 ? null : (graphRef.current?.turns[at]?.turnId ?? null)
  }, [])

  const showGraph = useCallback(() => setView('graph'), [])
  const clearTurnFocus = useCallback(() => setTurnFocus(null), [])
  /* Drilling in narrows and takes you to the graph, where the turn now fits. */
  const drillIntoTurn = useCallback((turnId: string) => {
    setTurnFocus(turnId)
    setView('graph')
  }, [])
  const clearFilters = useCallback(() => setFilters(NO_FILTERS), [])
  const [droppedModel, setDroppedModel] = useState<string | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  )

  /*
   * Follow the operating system's reduced-motion preference while the page is
   * open, not only at the moment it loaded.
   *
   * The initial state above reads the preference once. Someone who turns
   * "reduce motion" on in their OS while the cockpit is already open is making
   * a deliberate, system-level request, and had to reload for it to be heard.
   * The in-page toggle remains available and simply overrides until the OS
   * preference next changes.
   */
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (query === undefined) return
    const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  const selectedRef = useRef<string | null>(null)
  selectedRef.current = selectedSession

  /*
   * The replay stop, remembered by the turn's own id.
   *
   * `turnAt` is a position in `graph.turns`, because that is what the scrubber
   * steps through. Positions were assumed stable on the grounds that the
   * journal only ever appends — but a segment that was unreadable can become
   * readable, and the reader does pick it up. That inserts a turn *before* the
   * one you were watching and slides every later position down by one.
   *
   * Measured on a record whose third turn was corrupt: parked on Turn 4, the
   * segment was repaired, and the stop silently became Turn 3. So the identity
   * is held here and the position is recomputed from it whenever the graph
   * changes.
   */
  /** Ticket for the most recent session load; older loads are discarded. */
  const loadTicketRef = useRef(0)

  const stopTurnIdRef = useRef<string | null>(null)
  const graphRef = useRef<GraphPayload | null>(null)
  graphRef.current = graph

  // --- loading ----------------------------------------------------------

  const loadSessions = useCallback(async () => {
    try {
      const data = await api.sessions()
      setSessions(data.sessions)
      if (selectedRef.current === null && data.sessions.length > 0) {
        setSelectedSession(data.sessions[0]!.id)
      }
    } catch (e) {
      if (e instanceof Unauthenticated) setAuthed(false)
      else setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  /**
   * Read a session.
   *
   * `open` is a deliberate move to a different session, and resets what you
   * were looking at. `refresh` is the journal gaining a segment underneath
   * you, and must not.
   *
   * The distinction is the whole point. A recording session writes a segment
   * every turn, and the first version reset the selection and the replay stop
   * on each one — so while a session was actually running, selecting an event
   * or pausing replay lasted until the next turn and no longer. Measured:
   * selection `n40` became null and "replay stopped at turn 4" became live.
   *
   * Keeping the view state is safe because the journal is append-only and
   * immutable: a node that exists keeps existing, and an appended turn cannot
   * renumber the positions of the turns already in the array, so the replay
   * stop still addresses the turn it did before.
   */
  const loadSession = useCallback(async (id: string, mode: 'open' | 'refresh' = 'open') => {
    /*
     * Every load takes a ticket. Switching sessions quickly, or a refresh
     * landing after you have moved on, would otherwise let a slow response for
     * the old session overwrite the new one's data while the rail still showed
     * the new session selected — the view and the label disagreeing, with no
     * error anywhere.
     */
    const ticket = (loadTicketRef.current += 1)
    if (mode === 'open') setLoadingSession(true)
    try {
      const [d, g] = await Promise.all([api.session(id), api.graph(id)])
      if (ticket !== loadTicketRef.current) return
      setDetail(d)
      setGraph(g)
      if (mode === 'open') {
        setSelectedNode(null)
        setTurnAt(-1)
        stopTurnIdRef.current = null
        setPlaying(false)
        setTurnFocus(null)
        /*
         * A model filter is chosen from the previous session's model list.
         * Left in place it matches no turn here, and the new session looks
         * empty rather than filtered. Drop just that term, keep the rest, and
         * say so. On a refresh the session has not changed, so nothing is
         * reconciled and the filter stands.
         */
        setFilters((current) => {
          const { filters: next, droppedModel: dropped } = reconcileFilters(current, d)
          setDroppedModel(dropped)
          return next
        })
      }
    } catch (e) {
      if (ticket !== loadTicketRef.current) return
      if (e instanceof Unauthenticated) setAuthed(false)
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mode === 'open' && ticket === loadTicketRef.current) setLoadingSession(false)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        setMeta(await api.meta())
        setAuthed(true)
      } catch {
        setAuthed(false)
      }
    })()
  }, [])

  useEffect(() => {
    if (authed !== true) return
    void loadSessions()
  }, [authed, loadSessions])

  useEffect(() => {
    if (authed !== true || selectedSession === null) return
    void loadSession(selectedSession)
  }, [authed, selectedSession, loadSession])

  // --- live segments ----------------------------------------------------

  useEffect(() => {
    if (authed !== true) return
    const note = (text: string) => setFeed((f) => [{ at: Date.now(), text }, ...f].slice(0, 60))

    /*
     * A dropped stream and a dead credential look identical from here.
     *
     * `EventSource` reports an error without a status, and it retries for
     * ever. When the cockpit restarts it mints a fresh per-run token, so the
     * cookie the page is holding is now rejected — and the page sat on
     * "reconnecting" indefinitely, still showing the last data it had as
     * though it were live. Measured after a restart: `/api/meta` returned 401
     * while the page claimed to be reconnecting and kept 129 stale rows on
     * screen.
     *
     * So on a stream error, ask once what kind of error it is. Only a 401
     * sends the page back to the gate, where the new token can be entered.
     */
    let probing = false
    const diagnose = () => {
      if (probing) return
      probing = true
      void api
        .meta()
        .catch((e) => {
          if (e instanceof Unauthenticated) setAuthed(false)
        })
        .finally(() => {
          probing = false
        })
    }

    return subscribe({
      onState: (state) => {
        setConnection(state)
        if (state === 'error') diagnose()
      },
      onHello: (d) => note(`watching ${count(d.sessions, 'session')}`),
      onSegment: (event: SegmentEvent) => {
        note(`segment · ${event.sessionId.slice(0, 8)} · ${event.segments.join(', ')}`)
        void loadSessions()
        if (event.sessionId === selectedRef.current) void loadSession(event.sessionId, 'refresh')
      },
    })
  }, [authed, loadSessions, loadSession])

  /*
   * Keep the stop on the same turn across a reload of the graph.
   *
   * Only the position is corrected; the turn you were watching is the turn you
   * keep watching. If that turn is no longer in the record at all the stop is
   * left where it is rather than guessed at.
   */
  useEffect(() => {
    const id = stopTurnIdRef.current
    if (graph === null || id === null) return
    const pos = graph.turns.findIndex((t) => t.turnId === id)
    if (pos >= 0 && pos !== turnAt) setTurnAt(pos)
  }, [graph, turnAt])

  // --- filtering --------------------------------------------------------

  const modelTurns = useMemo(() => {
    if (detail === null || filters.model === '') return null
    return new Set(
      detail.models.filter((m) => (m.actual ?? m.engineResolved) === filters.model).map((m) => m.turnId),
    )
  }, [detail, filters.model])

  const visible = useMemo(() => {
    if (graph === null || !isFiltered(filters)) return null

    const q = filters.query.trim().toLowerCase()
    const keep = new Set<string>()
    for (const node of graph.nodes) {
      if (filters.kinds.size > 0 && !filters.kinds.has(node.kind)) continue
      if (q !== '' && !node.label.toLowerCase().includes(q) && !node.kind.includes(q)) continue
      if (modelTurns !== null && (node.turnId === undefined || !modelTurns.has(node.turnId))) continue
      keep.add(node.id)
    }

    if (filters.provenance !== 'all') {
      const touching = new Set<string>()
      for (const edge of graph.edges) {
        if (edge.provenance !== filters.provenance) continue
        if (keep.has(edge.from)) touching.add(edge.from)
        if (keep.has(edge.to)) touching.add(edge.to)
      }
      return touching
    }
    return keep
  }, [graph, filters, modelTurns])

  /*
   * The filter and the drilled-into turn compose. Both set events back rather
   * than removing them, so narrowing twice is still a narrowing and the whole
   * record stays listed underneath.
   */
  const narrowed = useMemo(() => {
    if (graph === null || turnFocus === null) return visible
    const inTurn = eventsInTurn(graph, turnFocus)
    if (visible === null) return inTurn
    const both = new Set<string>()
    for (const id of inTurn) if (visible.has(id)) both.add(id)
    return both
  }, [graph, turnFocus, visible])

  const inWindow = useMemo(() => {
    if (graph === null || turnAt < 0) return null
    const ids = new Set<string>()
    for (let i = 0; i <= turnAt && i < graph.turns.length; i += 1) {
      for (const id of graph.turns[i]!.nodeIds) ids.add(id)
    }
    return ids
  }, [graph, turnAt])

  const shownSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase()
    if (q === '') return sessions
    return sessions.filter(
      (s) => s.id.toLowerCase().includes(q) || (s.sessionModel ?? '').toLowerCase().includes(q),
    )
  }, [sessions, sessionQuery])

  // --- the gate ---------------------------------------------------------

  if (authed === null) return <Booting />
  if (authed === false) return <Gate onIn={() => setAuthed(true)} />

  const node = graph?.nodes.find((n) => n.id === selectedNode) ?? null
  const undrawable = graph?.edges.filter((e) => !isDrawable(e)).length ?? 0
  const level = integrityLevel(detail)
  const current = sessions.find((s) => s.id === selectedSession) ?? null

  /*
   * The right-hand surface is contextual. A selected node shows the inspector;
   * an instrument button overrides it. When neither applies there is no
   * surface at all — that emptiness is the layout, not an oversight.
   */
  /*
   * In the graph view a selected node opens the inspector on the right. In the
   * activity view the detail pane already shows that node, so the contextual
   * surface is reserved for instruments and does not compete with it.
   */
  const showing: Instrument | 'inspector' | null =
    instrument !== null ? instrument : view === 'graph' && node !== null ? 'inspector' : null

  const instruments: [Exclude<Instrument, null>, string][] = [
    ['analytics', 'Analytics'],
    ['filters', 'Filters'],
    ['integrity', 'Integrity'],
  ]

  /**
   * A name worth reading, when the journal recorded one.
   *
   * The session segment stores `projectRoot`, so a session can be called
   * `nexus` or `gitfixture` rather than `ece5-4dce` — which was the middle of
   * a v4 UUID and carried no meaning at all. The id stays, as secondary
   * metadata, because it is what identifies the session on disk. Nothing is
   * invented: with no recorded root, the short id is the name.
   */
  const projectName =
    current?.projectRoot == null
      ? null
      : (current.projectRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? null)
  const sessionName = projectName !== null && projectName !== '' ? projectName : current?.id.slice(0, 8) ?? null
  const day = (() => {
    const ms = current?.startedAt ?? current?.endedAt ?? null
    if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'Session'
    const d = new Date(ms)
    const today = new Date()
    const same = (a: Date, b: Date) => a.toDateString() === b.toDateString()
    if (same(d, today)) return 'Session · today'
    if (same(d, new Date(today.getTime() - 86_400_000))) return 'Session · yesterday'
    return `Session · ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`
  })()

  return (
    <div
      className={[
        'workspace',
        `view-${view}`,
        reducedMotion ? 'calm' : '',
        showing !== null ? 'has-contextual' : '',
        graph !== null && graph.nodes.length === 0 ? 'is-empty' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/*
        The sky. The canvas inside it is transparent and the bloom is drawn
        into the canvas from the node positions, so this layer is pure
        atmosphere and never tints a datum.
      */}
      <div className="stage">
        {graph !== null && graph.nodes.length > 0 && (
          <GraphCanvas
            sessionId={graph.sessionId ?? 'unknown'}
            nodes={graph.nodes}
            edges={graph.edges}
            selectedId={selectedNode}
            onSelect={setSelectedNode}
            visible={narrowed}
            inWindow={inWindow}
            reducedMotion={reducedMotion}
            onStatus={setStatus}
            undrawable={undrawable}
            dangling={graph.danglingEdges.length}
            status={status}
          />
        )}
        {graph === null && (
          <div className="empty-sky">
            <p className="fine">Select a session to plot it.</p>
          </div>
        )}
        {graph !== null && graph.nodes.length === 0 && (
          /*
           * The explanation is the content here, so it gets the weight. The
           * identity block steps back (`.workspace.is-empty`) rather than
           * shouting an id and three zeros over an empty canvas.
           */
          <div className="empty-sky">
            <h2>This session recorded no graph.</h2>
            <p>
              {graph.rejected.length > 0
                ? 'Its segments could not be read, so nothing can be drawn from them. Open Integrity for the detail.'
                : 'The journal holds a session record but no completed turn. Nothing has been inferred to fill the gap.'}
            </p>
          </div>
        )}
      </div>

      {view === 'structure' && (
        <section className="activity-view" data-chrome aria-label="Structure">
          <div className="av-head">
            <span className="av-session">{sessionName ?? 'Session'}</span>
            {current !== null && <span className="av-id mono fine">{current.id}</span>}
            <span className="av-counts fine">structural overview · derived</span>
          </div>
          <div className="av-list">
            <Structure
              graph={graph}
              loading={loadingSession}
              error={error}
              turnFocus={turnFocus}
              onDrillIn={drillIntoTurn}
              onClearFocus={clearTurnFocus}
              onSelect={setSelectedNode}
            />
          </div>
          <div className="av-detail">
            <div className="ctx-head">
              <span className="ctx-title">{node === null ? 'Event' : 'Event detail'}</span>
              {node !== null && (
                <button type="button" className="quiet sm" onClick={showGraph}>
                  Show in graph
                </button>
              )}
            </div>
            <div className="ctx-body">
              {node === null ? (
                <p className="fine">
                  Open a link between turns to read the relationships it summarises, or
                  drill into a turn to narrow the graph to it.
                </p>
              ) : (
                <Inspector
                  node={node}
                  nodes={graph?.nodes ?? []}
                  edges={graph?.edges ?? []}
                  detail={detail}
                  onSelect={setSelectedNode}
                />
              )}
            </div>
          </div>
        </section>
      )}

      {/*
        --- Activity, full width -------------------------------------------
        Laid over the stage rather than replacing it: the canvas keeps its
        layout and viewport so returning to the graph returns to where you
        were. The right pane is the same inspector the graph view uses, so an
        event's detail is one place, not two.
      */}
      {view === 'activity' && (
        <section className="activity-view" data-chrome aria-label="Activity">
          {/*
            The hero identity block belongs to the graph view and overlaps this
            one, so it is suppressed here — but the session it names is still
            the context you are reading, so it is restated compactly instead of
            dropped.
          */}
          <div className="av-head">
            <span className="av-session">{sessionName ?? 'Session'}</span>
            {current !== null && <span className="av-id mono fine">{current.id}</span>}
            {detail !== null && (
              <span className="av-counts fine">
                {count(detail.counts.nodes, 'event')} · {count(detail.turns, 'turn')} ·{' '}
                {detail.counts.observedEdges} observed · {detail.counts.inferredEdges} inferred
              </span>
            )}
          </div>

          <div className="av-list">
            <Activity
              graph={graph}
              detail={detail}
              loading={loadingSession}
              error={error}
              selectedId={selectedNode}
              onSelect={setSelectedNode}
              visible={narrowed}
              inWindow={inWindow}
              turnAt={turnAt}
              onSeek={seekTo}
              onShowInGraph={showGraph}
              onClearFilters={clearFilters}
            />
          </div>
          <div className="av-detail">
            <div className="ctx-head">
              <span className="ctx-title">{node === null ? 'Event' : 'Event detail'}</span>
              {node !== null && (
                <button type="button" className="quiet sm" onClick={() => setView('graph')}>
                  Show in graph
                </button>
              )}
            </div>
            <div className="ctx-body">
              {node === null ? (
                <p className="fine">
                  Select an event on the left to read what the journal recorded about it.
                </p>
              ) : (
                <Inspector
                  node={node}
                  nodes={graph?.nodes ?? []}
                  edges={graph?.edges ?? []}
                  detail={detail}
                  onSelect={setSelectedNode}
                />
              )}
            </div>
          </div>
        </section>
      )}

      {/* --- the rail: permanent, vertical, the standing strip --------- */}
      <aside className="rail" data-chrome>
        <Mark />
        <button
          type="button"
          className="rail-open"
          aria-expanded={browsing}
          onClick={() => setBrowsing(!browsing)}
        >
          Sessions · {sessions.length}
        </button>
        {/*
          The rail carries the few most recent sessions as chips, so switching
          is one click from the hero. The full list — search, grouping, every
          session — is one click further, in the browser panel.
        */}
        <div className="rail-chips">
          {sessions.slice(0, 7).map((sx) => (
            <button
              key={sx.id}
              type="button"
              className="rail-chip"
              aria-current={sx.id === selectedSession}
              title={`${sx.id} · ${count(sx.turns, 'turn')} · ${count(sx.counts.nodes, 'node')}`}
              onClick={() => setSelectedSession(sx.id)}
            >
              {sx.id.slice(0, 2)}
            </button>
          ))}
        </div>
      </aside>

      {/* --- top bar: text links, no plate ---------------------------- */}
      <header className="hud" data-chrome>
        <span className="wordmark">NEXUS</span>

        <div className="views" role="group" aria-label="View">
          {([['graph', 'Graph'], ['structure', 'Structure'], ['activity', 'Activity']] as [View, string][]).map(([key, title]) => (
            <button
              key={key}
              type="button"
              className="view-tab"
              aria-pressed={view === key}
              onClick={() => setView(key)}
            >
              {title}
            </button>
          ))}
        </div>

        <div className="hud-right">
          <nav className="nav">
            {instruments.map(([key, title]) => (
              <button
                key={key}
                type="button"
                aria-pressed={instrument === key}
                onClick={() => setInstrument(instrument === key ? null : key)}
              >
                {title}
                {/* An incomplete reconstruction stays visible with the
                    surface shut. Absence is information. */}
                {key === 'integrity' && level !== 'ok' && <span className={`flag ${level}`} />}
                {key === 'filters' && isFiltered(filters) && <span className="flag warn" />}
              </button>
            ))}
          </nav>

          {/*
            Labelling the update source is a correctness requirement — a turn
            boundary must never be read as a token stream — so this stays
            visible at all times, with the full sentence in its tooltip and
            again under the scrubber.
          */}
          <span
            className="badge source-chip"
            title="Updates arrive when a journal segment is written, which happens as a turn completes. This is not a token-level live stream."
          >
            journal · turn boundaries
          </span>

          <label className="toggle">
            <input
              type="checkbox"
              checked={reducedMotion}
              onChange={(e) => setReducedMotion(e.target.checked)}
            />
            reduced motion
          </label>

          <span className={`badge ${connection === 'open' ? 'ok' : connection === 'error' ? 'bad' : ''}`}>
            <span className="dot" />
            {connection === 'open' ? 'watching' : connection === 'error' ? 'reconnecting' : 'connecting'}
          </span>
        </div>
      </header>

      {/* --- identity: a name, then the figures that are the content ---- */}
      {current !== null && sessionName !== null && (
        <div className="hero" data-chrome data-reserve>
          <div className="eyebrow">{day}</div>
          <h1 className="display">{sessionName}</h1>
          <p className="session-id mono">{current.id}</p>
          <p className="subline">
            {current.sessionModel ?? 'unknown model'} &nbsp;·&nbsp; {count(current.turns, 'turn')}
            {detail?.capture?.storeContent === false && (
              <>
                {' '}&nbsp;·&nbsp; <span className="withheld">metadata only</span>
              </>
            )}
          </p>

          {detail !== null && (
            <div className="figures">
              <div className="fig">
                <div className="n">{detail.counts.nodes.toLocaleString()}</div>
                <div className="k">{detail.counts.nodes === 1 ? 'node' : 'nodes'}</div>
              </div>
              <div className="fig observed">
                <div className="n">{detail.counts.observedEdges.toLocaleString()}</div>
                <div className="k">observed</div>
              </div>
              <div className="fig inferred">
                <div className="n">{detail.counts.inferredEdges.toLocaleString()}</div>
                <div className="k">inferred</div>
              </div>
            </div>
          )}

          {/* Ambient, and only while the right slot is empty. */}
          {showing === null && feed.length > 0 && (
            <ol className="hero-feed">
              {feed.slice(0, 3).map((f) => (
                <li key={`${f.at}-${f.text}`}>
                  <span className="when">{new Date(f.at).toLocaleTimeString()}</span>
                  <span>{f.text}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

            {error !== null && (
        <div className="surface error-toast" role="alert">
          {error}{' '}
          <button type="button" className="quiet sm" onClick={() => setError(null)}>
            dismiss
          </button>
        </div>
      )}

      {/* --- the session browser: summoned from the rail --------------- */}
      {browsing && (
        <aside className="browser surface" data-chrome>
          <div className="browser-head">
            <span className="browser-title">Sessions</span>
            <span className="fine">{shownSessions.length}</span>
            <button
              type="button"
              className="icon sm quiet"
              aria-label="Close sessions"
              onClick={() => setBrowsing(false)}
            >
              {Icon.close()}
            </button>
          </div>
          <div className="browser-body">
            <input
              type="search"
              value={sessionQuery}
              placeholder="filter sessions…"
              aria-label="Filter sessions"
              onChange={(e) => setSessionQuery(e.target.value)}
            />
            <SessionList
              sessions={shownSessions}
              selected={selectedSession}
              onSelect={(id) => {
                setSelectedSession(id)
                setBrowsing(false)
              }}
            />
          </div>
        </aside>
      )}

      {turnFocus !== null && view === 'graph' && (
        <div className="dropped-filter" role="status">
          <span className="fine">
            Narrowed to one turn from the structural overview. The rest of the
            session is set back, not removed.
          </span>
          <button type="button" className="quiet sm" onClick={clearTurnFocus}>
            Show all
          </button>
        </div>
      )}

      {droppedModel !== null && (
        <div className="dropped-filter" role="status">
          <span className="fine">
            The model filter <span className="mono">{droppedModel}</span> was cleared: this
            session never used it. Your other filters were kept.
          </span>
          <button type="button" className="quiet sm" onClick={() => setDroppedModel(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* --- replay: only when there is something to replay ------------ */}
      {graph !== null && graph.turns.length > 0 && (
        <div className="transport" data-chrome>
          <Timeline
            turns={graph.turns}
            at={turnAt}
            onSeek={seekTo}
            playing={playing}
            onPlaying={setPlaying}
            missing={graph.rejected.length}
            reducedMotion={reducedMotion}
          />
        </div>
      )}

      {/* --- the contextual surface: absent until needed --------------- */}
      {showing !== null && detail !== null && (
        <aside className="contextual" data-chrome>
          <div className="ctx-head">
            <span className="ctx-title">
              {showing === 'inspector' ? 'Inspector' : instruments.find(([k]) => k === showing)?.[1]}
            </span>
            <button
              type="button"
              className="icon sm quiet"
              aria-label="Close"
              onClick={() => (instrument !== null ? setInstrument(null) : setSelectedNode(null))}
            >
              {Icon.close()}
            </button>
          </div>

          <div className="ctx-body">
            {showing === 'inspector' ? (
              <>
                <Inspector
                  node={node}
                  nodes={graph?.nodes ?? []}
                  edges={graph?.edges ?? []}
                  detail={detail}
                  onSelect={setSelectedNode}
                />
                {meta !== null && (
                  <p className="fine" style={{ marginTop: 'var(--s5)' }}>
                    journal: <span className="mono">{meta.journalRoot}</span>
                  </p>
                )}
              </>
            ) : showing === 'analytics' ? (
              <Analytics detail={detail} />
            ) : showing === 'filters' ? (
              <FilterPanel filters={filters} onChange={setFilters} detail={detail} />
            ) : (
              <Integrity detail={detail} />
            )}
          </div>
        </aside>
      )}
    </div>
  )
}

// --- boot and gate --------------------------------------------------------

function Booting(): JSX.Element {
  return (
    <div className="gate">
      <p className="fine">Connecting…</p>
    </div>
  )
}

function Gate({ onIn }: { onIn: () => void }): JSX.Element {
  const [token, setToken] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  return (
    <div className="gate">
      <form
        className="gate-card surface"
        onSubmit={(e) => {
          e.preventDefault()
          const value = token.trim()
          if (value === '' || busy) return
          setBusy(true)
          void signIn(value)
            .then((ok) => {
              if (ok) {
                // Cleared at once: the cookie is the credential now, and there
                // is no reason to keep the raw token in memory.
                setToken('')
                onIn()
              } else {
                setProblem('That token is not right.')
              }
            })
            .catch(() => setProblem('The cockpit is not reachable. Is it still running?'))
            .finally(() => setBusy(false))
        }}
      >
        <Mark size={28} />
        <h1>NEXUS</h1>
        <p className="fine">A read-only viewer for journal segments</p>

        <label className="field" htmlFor="token" style={{ marginTop: 'var(--s5)', textAlign: 'left' }}>
          <span>Run token</span>
        </label>
        <input
          id="token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="paste the token printed by npm run cockpit"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <button
          type="submit"
          className="primary"
          disabled={busy}
          style={{ marginTop: 'var(--s3)', width: '100%' }}
        >
          {busy ? 'checking…' : 'Open'}
        </button>
        {problem !== null && (
          <p className="fine" style={{ color: 'var(--bad)', marginTop: 'var(--s2)' }}>
            {problem}
          </p>
        )}
        <p className="fine" style={{ marginTop: 'var(--s4)' }}>
          Sent once, then held in a cookie this page cannot read. It is never placed in a URL.
        </p>
      </form>
    </div>
  )
}

export { OBSERVED_EDGE, INFERRED_EDGE, Icon }
