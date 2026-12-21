/**
 * The NEXUS cockpit: a local, read-only viewer for journal segments.
 *
 * Started by the user, never by the mod. It binds the loopback interface
 * only, serves one page, and pushes a Server-Sent Event when a **complete**
 * journal segment becomes readable. It is not a token stream and does not
 * pretend to be: the journal is written at turn boundaries, so a turn is the
 * finest granularity that exists.
 *
 * ## Security posture, in one place
 *
 *   - binds `127.0.0.1` explicitly — never `0.0.0.0`, never `::`
 *   - a 256-bit per-run token, required on every data request and on the
 *     event stream; presented once, then held in an `HttpOnly` cookie so no
 *     page script can read it, copy it into storage, or send it onward
 *   - the token never appears in a URL, so it cannot reach shell history, the
 *     address bar, a `Referer` header or any path-logging middleware
 *   - static files come from a fixed allowlist, so no request can name a path
 *   - every session id is pattern-checked, prefix-checked and symlink-checked
 *     before it reaches the filesystem (`core.ts`)
 *   - read-only: there is no route that writes anything, anywhere
 *   - no outbound requests, no telemetry, no CDN
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_LIMITS,
  checkRoot,
  detail,
  graphOf,
  isAuthorised,
  listSessionIds,
  makeToken,
  resolveSessionDir,
  scanSession,
  sessionCookie,
  summarise,
  tokensMatch,
  type Fs,
  type Limits,
  type SessionScan,
} from './core.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

/** The real filesystem, in the shape `core.ts` asks for. */
const realFs: Fs = {
  readdirSync: (path, options) => readdirSync(path, options),
  lstatSync: (path) => lstatSync(path),
  realpathSync: (path) => realpathSync(path),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  existsSync: (path) => existsSync(path),
}

/**
 * The static files, by exact request path.
 *
 * A map, not a directory join. A server that builds a path from the URL has to
 * get the escaping right every time; a server that cannot build one has
 * nothing to get wrong.
 */
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  // Built from tools/cockpit/ui and committed, so a clean checkout needs no
  // build step and no network. `npm run cockpit:check` fails if they drift.
  '/app.bundle.js': { file: 'app.bundle.js', type: 'text/javascript; charset=utf-8' },
  '/worker.js': { file: 'worker.js', type: 'text/javascript; charset=utf-8' },
}

/** Largest request body accepted, for the one route that takes one. */
const MAX_BODY_BYTES = 4096

/** Delay on a failed token, so a local brute force gets no throughput. */
const AUTH_FAIL_DELAY_MS = 250

export interface CockpitOptions {
  /** The journal base directory: the one holding session directories. */
  root: string
  /** 0 asks the OS for a free port, which is the default. */
  port?: number
  limits?: Limits
  /** How often to re-scan, as a backstop for an unreliable watcher. */
  pollMs?: number
  /** Supplied in tests; otherwise generated. */
  token?: string
}

export interface Cockpit {
  url: string
  token: string
  port: number
  address: string
  close(): Promise<void>
}

interface Client {
  res: ServerResponse
  id: number
}

/**
 * Start the cockpit.
 *
 * Returns once the socket is listening, so a caller — the CLI or a test — can
 * use the URL immediately.
 */
export async function startCockpit(options: CockpitOptions): Promise<Cockpit> {
  const rootCheck = checkRoot(options.root)
  if (!rootCheck.ok) throw new Error(rootCheck.reason)
  const root = rootCheck.root

  const limits = options.limits ?? DEFAULT_LIMITS
  const token = options.token ?? makeToken()
  const pollMs = options.pollMs ?? 2000

  /** Segment names already seen parsed, per session. */
  const seen = new Map<string, Set<string>>()
  const clients = new Set<Client>()
  let nextClientId = 1
  /** Filled in once the socket is listening; the cookie name depends on it. */
  let boundPort = 0

  // --- scanning ---------------------------------------------------------

  function scan(id: string): SessionScan | null {
    const verdict = resolveSessionDir(realFs, root, id)
    if (!verdict.ok) return null
    return scanSession(realFs, verdict.dir, id, limits)
  }

  function sessionIds(): string[] {
    return listSessionIds(realFs, root, limits).ids
  }

  /**
   * Find segments that have become readable since the last look.
   *
   * Keyed on segments that **parse**. A half-written file is not announced; it
   * is announced when the write finishes and it parses, which is what "a
   * complete segment became available" means.
   */
  function newlyAvailable(): { sessionId: string; segments: string[]; summary: ReturnType<typeof summarise> }[] {
    const out: { sessionId: string; segments: string[]; summary: ReturnType<typeof summarise> }[] = []

    for (const id of sessionIds()) {
      const s = scan(id)
      if (s === null) continue

      const parsed = new Set(s.parsed.filter((p) => p.result.ok).map((p) => p.name))
      const before = seen.get(id) ?? new Set<string>()
      const fresh = [...parsed].filter((name) => !before.has(name)).sort()

      seen.set(id, parsed)
      if (fresh.length > 0) out.push({ sessionId: id, segments: fresh, summary: summarise(s) })
    }

    return out
  }

  /** Note everything currently readable without announcing it. */
  function primeSeen(): void {
    for (const id of sessionIds()) {
      const s = scan(id)
      if (s === null) continue
      seen.set(id, new Set(s.parsed.filter((p) => p.result.ok).map((p) => p.name)))
    }
  }

  // --- the event stream -------------------------------------------------

  function send(client: Client, event: string, data: unknown): void {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch {
      // A client that has gone away is dropped on the next sweep.
      clients.delete(client)
    }
  }

  function broadcast(event: string, data: unknown): void {
    for (const client of clients) send(client, event, data)
  }

  let sweeping = false
  function sweep(): void {
    if (sweeping) return
    sweeping = true
    try {
      for (const change of newlyAvailable()) {
        /*
         * `journal-segment`, not `message`: the name says where the data came
         * from. The page labels it the same way, so nobody reads a turn
         * boundary as a live token feed.
         */
        broadcast('journal-segment', {
          sessionId: change.sessionId,
          segments: change.segments,
          summary: change.summary,
          at: Date.now(),
          source: 'journal',
        })
      }
    } catch {
      // A scan failure must not kill the watcher; the next sweep tries again.
    } finally {
      sweeping = false
    }
  }

  // --- routing ----------------------------------------------------------

  function deny(res: ServerResponse, status: number, reason: string): void {
    /*
     * A short, fixed reason. No stack, no path, no hint about whether a
     * session exists — an unauthenticated caller learns only that it was
     * refused.
     */
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: reason }))
  }

  function json(res: ServerResponse, body: unknown): void {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      // This page loads nothing but its own files and talks to nobody.
      'content-security-policy':
        "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    })
    res.end(JSON.stringify(body))
  }

  async function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolveBody) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          // Stop reading rather than buffering whatever arrives.
          req.destroy()
          resolveBody(null)
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolveBody(null))
    })
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // Nothing from an exception reaches the client.
      try {
        deny(res, 500, 'internal error')
      } catch {
        /* the response was already gone */
      }
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    // Only the path is used; a query string is never read, because nothing
    // here is addressed by one.
    const path = (req.url ?? '/').split('?')[0] ?? '/'

    const headers = {
      cookie: req.headers.cookie,
      authorization: req.headers.authorization,
    }

    // --- the page shell, unauthenticated by design ---------------------
    // It carries no session data: it is the form that asks for the token.
    if (method === 'GET' && Object.hasOwn(STATIC, path)) {
      const entry = STATIC[path]!
      let body: string
      try {
        body = readFileSync(join(HERE, 'public', entry.file), 'utf8')
      } catch {
        deny(res, 500, 'the cockpit page is missing')
        return
      }
      res.writeHead(200, {
        'content-type': entry.type,
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      })
      res.end(body)
      return
    }

    // --- presenting the token ------------------------------------------
    if (method === 'POST' && path === '/api/auth') {
      const body = await readBody(req)
      if (body === null) {
        deny(res, 413, 'request too large')
        return
      }
      let presented = ''
      try {
        const parsed: unknown = JSON.parse(body === '' ? '{}' : body)
        if (typeof parsed === 'object' && parsed !== null) {
          const value = (parsed as Record<string, unknown>)['token']
          if (typeof value === 'string') presented = value
        }
      } catch {
        deny(res, 400, 'expected JSON')
        return
      }

      if (!tokensMatch(presented, token)) {
        // A fixed delay costs a legitimate user nothing and removes any
        // throughput a local guessing loop might have had.
        await new Promise((r) => setTimeout(r, AUTH_FAIL_DELAY_MS))
        deny(res, 401, 'that token is not right')
        return
      }

      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': sessionCookie(token, boundPort),
      })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    // --- everything below needs the token ------------------------------
    if (!isAuthorised(headers, token, boundPort)) {
      deny(res, 401, 'authentication required')
      return
    }

    if (method === 'GET' && path === '/api/meta') {
      json(res, {
        // The root the user themselves passed on the command line. No request
        // can change it, and no request can name any other path.
        journalRoot: root,
        limits,
        pollMs,
        /*
         * Stated in the payload so the page cannot describe itself as
         * anything else.
         */
        updateSource: 'journal segments, written when a turn completes',
        isLiveTokenStream: false,
        readOnly: true,
      })
      return
    }

    if (method === 'GET' && path === '/api/sessions') {
      const summaries = []
      const listing = listSessionIds(realFs, root, limits)
      for (const id of listing.ids) {
        const s = scan(id)
        if (s === null) continue
        summaries.push(summarise(s))
      }
      // Newest first, by whichever timestamp the journal actually carries.
      summaries.sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))
      json(res, { sessions: summaries, skipped: listing.skipped })
      return
    }

    if (method === 'GET' && path.startsWith('/api/graph/')) {
      const id = decodeURIComponent(path.slice('/api/graph/'.length))
      const verdict = resolveSessionDir(realFs, root, id)
      if (!verdict.ok) {
        deny(res, verdict.status, verdict.reason)
        return
      }
      json(res, graphOf(scanSession(realFs, verdict.dir, id, limits)))
      return
    }

    if (method === 'GET' && path.startsWith('/api/session/')) {
      const id = decodeURIComponent(path.slice('/api/session/'.length))
      const verdict = resolveSessionDir(realFs, root, id)
      if (!verdict.ok) {
        deny(res, verdict.status, verdict.reason)
        return
      }
      json(res, detail(scanSession(realFs, verdict.dir, id, limits)))
      return
    }

    if (method === 'GET' && path === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })

      const client: Client = { res, id: nextClientId++ }
      clients.add(client)

      send(client, 'hello', {
        source: 'journal',
        isLiveTokenStream: false,
        note: 'Updates arrive when a journal segment is written, which happens as a turn completes.',
        sessions: sessionIds().length,
      })

      // A comment line every 20 s keeps an idle connection from being closed
      // by anything in between, and costs one byte sequence.
      const keepAlive = setInterval(() => {
        try {
          res.write(': keep-alive\n\n')
        } catch {
          clients.delete(client)
        }
      }, 20_000)

      const drop = (): void => {
        clearInterval(keepAlive)
        clients.delete(client)
      }
      req.on('close', drop)
      req.on('error', drop)
      return
    }

    deny(res, 404, 'no such route')
  }

  // --- listen -----------------------------------------------------------

  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    /*
     * The host is explicit and not configurable. An option here would be a
     * footgun: the one thing this server must never do is accept a connection
     * from off the machine.
     */
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.removeListener('error', fail)
      done()
    })
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((done) => server.close(() => done()))
    throw new Error('the cockpit could not determine its own address')
  }

  boundPort = address.port

  // Nothing is announced for what was already on disk when the cockpit
  // started: those segments are not news.
  primeSeen()

  // --- watching ---------------------------------------------------------

  let watcher: FSWatcher | null = null
  try {
    watcher = watch(root, { recursive: true }, () => sweep())
  } catch {
    try {
      watcher = watch(root, () => sweep())
    } catch {
      // No watcher on this platform or path; the poll below is the only
      // mechanism, and the page is told how often it runs.
      watcher = null
    }
  }

  /*
   * A poll as well as a watcher, always.
   *
   * `fs.watch` misses events on network drives and on some platforms, and a
   * viewer that silently stops updating is worse than one that updates a
   * little late. The sweep is a directory listing and a parse of new files
   * only, so the cost of polling an idle journal is close to nothing.
   */
  const poll = setInterval(() => sweep(), pollMs)

  return {
    url: `http://127.0.0.1:${address.port}/`,
    token,
    port: address.port,
    address: address.address,
    async close(): Promise<void> {
      clearInterval(poll)
      watcher?.close()
      for (const client of clients) {
        try {
          client.res.end()
        } catch {
          /* already gone */
        }
      }
      clients.clear()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}

/** Resolve the default journal root: `<cwd>/.nexus/journal`. */
export function defaultRoot(cwd: string): string {
  return resolve(cwd, '.nexus', 'journal')
}
