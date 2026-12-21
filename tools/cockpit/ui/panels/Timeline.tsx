/**
 * The execution timeline, and replay.
 *
 * ## Why replay here is exact
 *
 * The journal writes one segment per completed turn, and each segment carries
 * that turn's **delta** — the nodes and edges that turn actually recorded. A
 * stop on this scrubber is a set of recorded facts, not a reconstruction from
 * a final snapshot. Nothing is interpolated between two stops, and a turn
 * whose segment was refused contributes no stop at all rather than a guessed
 * one.
 *
 * Playback steps from one recorded turn to the next on a timer. It is a
 * convenience for watching the order of events, not a simulation of the
 * session's real pacing — the journal records when a turn ended, not how its
 * tokens arrived, and the note beneath says so.
 */

import { useEffect } from 'react'

import { Icon } from '../Icons.tsx'
import { count } from '../plural.ts'
import type { TurnSlice } from '../types.ts'

export interface TimelineProps {
  turns: TurnSlice[]
  /** -1 means the whole session: no window at all. */
  at: number
  onSeek: (at: number) => void
  playing: boolean
  onPlaying: (playing: boolean) => void
  /** Turns the journal could not read, so the gap is visible on the scrubber. */
  missing: number
  reducedMotion: boolean
}

export function Timeline({
  turns,
  at,
  onSeek,
  playing,
  onPlaying,
  missing,
  reducedMotion,
}: TimelineProps): JSX.Element {
  useEffect(() => {
    if (!playing) return
    if (at >= turns.length - 1) {
      onPlaying(false)
      return
    }
    const timer = setTimeout(() => onSeek(at + 1), reducedMotion ? 1400 : 850)
    return () => clearTimeout(timer)
  }, [playing, at, turns.length, onSeek, onPlaying, reducedMotion])

  const live = at < 0
  const current = live ? null : (turns[at] ?? null)
  const none = turns.length === 0

  /*
   * What a control is *for* decides whether it exists.
   *
   * A zero-turn session has nothing to replay, and a one-turn session has
   * nothing to step between: a disabled scrubber and prev/next arrows across
   * the full width were chrome pretending to be function. Only controls that
   * can perform a meaningful action are rendered.
   */
  const canStep = turns.length > 1
  const canReplay = turns.length > 1
  if (none) return <></>

  return (
    <div className="timeline">
      <div className="tl-controls">
        {canReplay && (
          <button
            type="button"
            className="tl-play"
            aria-label={playing ? 'Pause replay' : 'Replay the session turn by turn'}
            onClick={() => {
              if (at < 0) onSeek(0)
              onPlaying(!playing)
            }}
          >
            {playing ? Icon.pause() : Icon.play()}
          </button>
        )}

        {canStep && (
          <button
            type="button"
            className="icon"
            disabled={at <= 0}
            onClick={() => onSeek(Math.max(0, at - 1))}
            aria-label="Previous turn"
          >
            {Icon.prev()}
          </button>
        )}

        {canStep && (
          <label className="tl-scrub">
            <span className="sr-only">Turn</span>
            <input
              type="range"
              min={-1}
              max={Math.max(-1, turns.length - 1)}
              value={at}
              onChange={(e) => {
                onPlaying(false)
                onSeek(Number(e.target.value))
              }}
              aria-valuetext={live ? 'the whole session' : `turn ${at + 1} of ${turns.length}`}
            />
          </label>
        )}

        {canStep && (
          <button
            type="button"
            className="icon"
            disabled={at >= turns.length - 1}
            onClick={() => onSeek(Math.min(turns.length - 1, at + 1))}
            aria-label="Next turn"
          >
            {Icon.next()}
          </button>
        )}

        <span className="tl-readout">
          {live ? `all ${count(turns.length, 'turn')}` : `turn ${at + 1} / ${turns.length}`}
        </span>

        {canStep && !live && (
          <button type="button" className="quiet sm" onClick={() => { onPlaying(false); onSeek(-1) }}>
            whole session
          </button>
        )}
      </div>

      {canStep && (
        <div className="tl-track" role="presentation">
          {turns.map((turn, i) => (
            <button
              key={turn.turnId + String(turn.index)}
              type="button"
              className={`tl-stop${!live && i <= at ? ' on' : ''}${!live && i === at ? ' now' : ''}`}
              title={`turn ${i + 1}: ${count(turn.nodeIds.length, 'node')}, ${count(turn.edgeIds.length, 'relationship')}`}
              onClick={() => { onPlaying(false); onSeek(i) }}
              aria-label={`Turn ${i + 1}, ${count(turn.nodeIds.length, 'node')}`}
            />
          ))}
        </div>
      )}

      <p className="fine">
        {current === null
          ? turns.length === 1
            ? 'One recorded turn. Nothing is interpolated — this is the turn as the journal stored it.'
            : 'Showing every turn the journal recorded.'
          : `Turns 1\u2013${at + 1}. This one recorded ${count(current.nodeIds.length, 'node')} and ${count(current.edgeIds.length, 'relationship')}.`}{' '}
        {canStep && 'Each stop is one recorded turn \u2014 nothing between them is interpolated.'}
        {missing > 0 && (
          <span style={{ color: 'var(--warn)' }}>
            {' '}
            {count(missing, 'segment')} could not be read, so {missing === 1 ? 'that turn is' : 'those turns are'}{' '}
            missing entirely.
          </span>
        )}
      </p>
    </div>
  )
}
