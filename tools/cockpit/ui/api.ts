/**
 * Talking to the cockpit.
 *
 * The token is never touched here. It was presented once at the gate and now
 * lives in an `HttpOnly` cookie the page cannot read, so every call is
 * `credentials: 'same-origin'` and nothing else.
 */

import type { GraphPayload, Meta, SessionDetail, SessionSummary } from './types.ts'

export class Unauthenticated extends Error {
  constructor() {
    super('authentication required')
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } })
  if (res.status === 401) throw new Unauthenticated()
  if (!res.ok) {
    let reason = `request failed (${res.status})`
    try {
      const body = (await res.json()) as { error?: string }
      if (typeof body.error === 'string') reason = body.error
    } catch {
      /* keep the generic reason */
    }
    throw new Error(reason)
  }
  return (await res.json()) as T
}

export const api = {
  meta: () => get<Meta>('/api/meta'),
  sessions: () => get<{ sessions: SessionSummary[]; skipped: { name: string; reason: string }[] }>('/api/sessions'),
  session: (id: string) => get<SessionDetail>(`/api/session/${encodeURIComponent(id)}`),
  graph: (id: string) => get<GraphPayload>(`/api/graph/${encodeURIComponent(id)}`),
}

/** Present the token once. The cookie it sets is the credential afterwards. */
export async function signIn(token: string): Promise<boolean> {
  const res = await fetch('/api/auth', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  return res.ok
}

export interface SegmentEvent {
  sessionId: string
  segments: string[]
  summary: SessionSummary
  at: number
  source: string
}

/**
 * Subscribe to journal segments.
 *
 * `EventSource` sends the cookie for a same-origin request, so the stream is
 * authenticated exactly as every other call is, and it reconnects by itself.
 * The caller is told about connection state so the page can say
 * "reconnecting" rather than looking live while it is not.
 */
export function subscribe(handlers: {
  onSegment: (event: SegmentEvent) => void
  onHello: (data: { sessions: number; note: string }) => void
  onState: (state: 'open' | 'error') => void
}): () => void {
  const stream = new EventSource('/api/events', { withCredentials: true })

  stream.addEventListener('open', () => handlers.onState('open'))
  stream.addEventListener('error', () => handlers.onState('error'))
  stream.addEventListener('hello', (event) => {
    try {
      handlers.onHello(JSON.parse((event as MessageEvent).data as string))
    } catch {
      /* a malformed frame is ignored rather than crashing the page */
    }
  })
  stream.addEventListener('journal-segment', (event) => {
    try {
      handlers.onSegment(JSON.parse((event as MessageEvent).data as string) as SegmentEvent)
    } catch {
      /* same */
    }
  })

  return () => stream.close()
}
