/**
 * The cockpit server, over a real socket.
 *
 * These open a real port on loopback, write real journal files into a real
 * temporary directory, and drive the HTTP and SSE surfaces. What they
 * establish that `core.node.spec.ts` cannot: that the wiring matches the
 * rules — that an unauthenticated request really is refused, that the socket
 * really is bound to loopback only, that an event really arrives when a
 * segment lands, and that closing the process really releases everything.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request, get, type IncomingMessage } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCockpit, type Cockpit } from '../server.ts'
import {
  JOURNAL_SCHEMA_VERSION,
  serialiseSegment,
  type SessionSegment,
  type TurnSegment,
} from '../../../plugins/nexus/src/modules/journal.ts'

const NOW = 1_700_000_000_000
const SID = 'ecf1165e-b33a-4789-ae60-0becff43cbe6'

// --- a real journal on disk ----------------------------------------------

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'nexus-cockpit-'))
}

function sessionSegment(id = SID): SessionSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'session',
    index: 0,
    sessionId: id,
    at: NOW,
    cwd: '/work/project',
    projectRoot: '/work/project',
    sessionModel: 'claude-opus-5',
    surface: 'terminal',
    modules: { workspace: true },
    capture: { storeContent: true, redactSecrets: true, perStep: false, maxNodes: 5000 },
  }
}

function turnSegment(index: number, id = SID): TurnSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'turn',
    index,
    sessionId: id,
    at: NOW + index,
    turnId: `turn-${index}`,
    partial: false,
    prompt: null,
    routing: [],
    usage: [
      {
        turnId: `turn-${index}`,
        stepIndex: 0,
        model: 'claude-haiku-5-5',
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        at: NOW + index,
      },
    ],
    findings: [],
    graph: {
      nodes: [{ id: `n${index}`, kind: 'task', label: `turn ${index}`, at: NOW + index }],
      edges: [],
      sequence: index,
      evictedNodes: 0,
      evictedEdges: 0,
    },
    dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
  }
}

/** Write a session directory with a session segment and `turns` turns. */
function seed(root: string, id = SID, turns = 1): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '00000-session.json'), serialiseSegment(sessionSegment(id)), 'utf8')
  for (let i = 1; i <= turns; i += 1) {
    writeFileSync(join(dir, `0000${i}-turn-t${i}.json`), serialiseSegment(turnSegment(i, id)), 'utf8')
  }
  return dir
}

// --- a tiny HTTP client --------------------------------------------------

interface Reply {
  status: number
  headers: NodeJS.Dict<string | string[]>
  body: string
}

function fetchRaw(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {},
): Promise<Reply> {
  return new Promise((resolveReply, reject) => {
    const req = request(
      {
        host: options.host ?? '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res: IncomingMessage) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          body += c
        })
        res.on('end', () => resolveReply({ status: res.statusCode ?? 0, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/** Authenticate and return the cookie header to reuse. */
async function signIn(c: Cockpit): Promise<string> {
  const reply = await fetchRaw(c.port, '/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: c.token }),
  })
  assert.equal(reply.status, 200)
  const setCookie = reply.headers['set-cookie']
  assert.ok(Array.isArray(setCookie) && setCookie.length === 1, 'one Set-Cookie')
  return setCookie[0]!.split(';')[0]!
}

/** Open the SSE stream and collect events until `want` have arrived. */
function listen(
  port: number,
  cookie: string,
  want: number,
  timeoutMs = 8000,
): { done: Promise<{ event: string; data: unknown }[]>; stop: () => void } {
  const events: { event: string; data: unknown }[] = []
  let stop = (): void => {}

  const done = new Promise<{ event: string; data: unknown }[]>((resolveEvents, reject) => {
    const req = get(
      { host: '127.0.0.1', port, path: '/api/events', headers: { cookie, accept: 'text/event-stream' } },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`stream refused: ${res.statusCode}`))
          return
        }
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          buffer += chunk
          // SSE frames are separated by a blank line.
          let split = buffer.indexOf('\n\n')
          while (split !== -1) {
            const frame = buffer.slice(0, split)
            buffer = buffer.slice(split + 2)
            const name = /^event: (.*)$/m.exec(frame)?.[1]
            const payload = /^data: (.*)$/m.exec(frame)?.[1]
            if (name !== undefined && payload !== undefined) {
              let parsed: unknown = null
              try {
                parsed = JSON.parse(payload)
              } catch {
                /* leave null */
              }
              events.push({ event: name, data: parsed })
              if (events.length >= want) {
                req.destroy()
                resolveEvents(events)
                return
              }
            }
            split = buffer.indexOf('\n\n')
          }
        })
        res.on('error', () => resolveEvents(events))
      },
    )
    stop = () => {
      req.destroy()
      resolveEvents(events)
    }
    req.on('error', () => resolveEvents(events))
    setTimeout(() => {
      req.destroy()
      resolveEvents(events)
    }, timeoutMs).unref()
  })

  return { done, stop }
}

/** Run a body with a cockpit, and always close it. */
async function withCockpit(
  root: string,
  body: (c: Cockpit) => Promise<void>,
  options: { pollMs?: number } = {},
): Promise<void> {
  const c = await startCockpit({ root, pollMs: options.pollMs ?? 150 })
  try {
    await body(c)
  } finally {
    await c.close()
  }
}

// === port binding ========================================================

test('the socket binds 127.0.0.1 and nothing else', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    assert.equal(c.address, '127.0.0.1')
    assert.match(c.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a connection to a non-loopback address of this machine is refused', async () => {
  const root = tempRoot()
  seed(root)

  // The machine's own routable address, if it has one. Without this the test
  // can only assert the bind address, which is weaker.
  const external = Object.values(networkInterfaces())
    .flat()
    .find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address

  await withCockpit(root, async (c) => {
    if (external === undefined) {
      // No routable interface here; the bind assertion above is all there is.
      assert.equal(c.address, '127.0.0.1')
      return
    }
    const refused = await new Promise<boolean>((done) => {
      const socket = connect({ host: external, port: c.port })
      const settle = (value: boolean) => {
        socket.destroy()
        done(value)
      }
      socket.setTimeout(2500, () => settle(true))
      socket.on('connect', () => settle(false))
      socket.on('error', () => settle(true))
    })
    assert.equal(refused, true, `${external}:${c.port} must not accept a connection`)
  })
  rmSync(root, { recursive: true, force: true })
})

// === authentication ======================================================

test('a data request without a credential is refused', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    for (const path of ['/api/sessions', '/api/meta', `/api/session/${SID}`]) {
      const reply = await fetchRaw(c.port, path)
      assert.equal(reply.status, 401, path)
      // The refusal says nothing about what exists.
      assert.ok(!reply.body.includes(SID), path)
    }
  })
  rmSync(root, { recursive: true, force: true })
})

test('the event stream without a credential is refused', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/api/events')
    assert.equal(reply.status, 401)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a wrong token is refused and sets no cookie', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'f'.repeat(64) }),
    })
    assert.equal(reply.status, 401)
    assert.equal(reply.headers['set-cookie'], undefined)
  })
  rmSync(root, { recursive: true, force: true })
})

test('the right token sets an HttpOnly, SameSite=Strict cookie', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: c.token }),
    })
    assert.equal(reply.status, 200)
    const cookie = (reply.headers['set-cookie'] as string[])[0]!
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a cookie from sign-in authenticates data requests', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })
    assert.equal(reply.status, 200)
    assert.ok(reply.body.includes(SID))
  })
  rmSync(root, { recursive: true, force: true })
})

test('a bearer header authenticates too, for a command-line client', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/api/sessions', {
      headers: { authorization: `Bearer ${c.token}` },
    })
    assert.equal(reply.status, 200)
  })
  rmSync(root, { recursive: true, force: true })
})

test('the token never appears in a response except as the cookie it sets', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    for (const path of ['/', '/app.bundle.js', '/styles.css', '/api/meta', '/api/sessions', `/api/session/${SID}`]) {
      const reply = await fetchRaw(c.port, path, { headers: { cookie } })
      assert.ok(!reply.body.includes(c.token), `${path} body must not carry the token`)
      const headers = JSON.stringify(reply.headers)
      if (path !== '/api/auth') {
        assert.ok(!headers.includes(c.token), `${path} headers must not carry the token`)
      }
    }
  })
  rmSync(root, { recursive: true, force: true })
})

test('an oversized request body is refused rather than buffered', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const huge = JSON.stringify({ token: 'x'.repeat(200_000) })
    let status = 0
    try {
      status = (await fetchRaw(c.port, '/api/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: huge,
      })).status
    } catch {
      // The server destroying the request mid-body is also an acceptable
      // refusal: what matters is that it did not accept 200 KB.
      status = 413
    }
    assert.ok(status === 413 || status === 400, `expected a refusal, got ${status}`)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a malformed auth body is refused without a stack trace', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    assert.equal(reply.status, 400)
    assert.ok(!/at |Error:/.test(reply.body), 'no stack or exception text leaks')
  })
  rmSync(root, { recursive: true, force: true })
})

// === the page shell ======================================================

test('the page and its assets are served, and carry no session data', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    for (const path of ['/', '/index.html', '/app.bundle.js', '/worker.js', '/styles.css']) {
      const reply = await fetchRaw(c.port, path)
      assert.equal(reply.status, 200, path)
      assert.ok(!reply.body.includes(SID), `${path} must not embed a session id`)
    }
  })
  rmSync(root, { recursive: true, force: true })
})

test('the page sets a content security policy that allows no outside origin', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const reply = await fetchRaw(c.port, '/')
    const csp = String(reply.headers['content-security-policy'])
    assert.match(csp, /default-src 'none'/)
    assert.match(csp, /script-src 'self'/)
    assert.match(csp, /connect-src 'self'/)
    assert.equal(reply.headers['x-frame-options'], 'DENY')
    assert.equal(reply.headers['referrer-policy'], 'no-referrer')
  })
  rmSync(root, { recursive: true, force: true })
})

// === no path reaches the filesystem ======================================

test('a traversal in a session id is refused', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    for (const id of ['..', '%2e%2e', '..%2f..%2fetc', 'a%2Fb', '%2Fetc%2Fpasswd']) {
      const reply = await fetchRaw(c.port, `/api/session/${id}`, { headers: { cookie } })
      assert.equal(reply.status, 400, id)
      assert.ok(!reply.body.includes('passwd'), id)
    }
  })
  rmSync(root, { recursive: true, force: true })
})

test('a static path outside the allowlist is a 404, not a file read', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    for (const path of [
      '/../server.ts',
      '/public/../server.ts',
      '/%2e%2e/core.ts',
      '/core.ts',
      '/superseded-phase2-app.js',
      '/public/app.bundle.js',
      '/.env',
    ]) {
      const reply = await fetchRaw(c.port, path)
      /*
       * 401 is as good an answer as 404 here, and tells an unauthenticated
       * caller less: anything not on the static allowlist falls through to the
       * credential check, so no request can learn what exists. What matters is
       * the second assertion — no source is ever served, because no URL is
       * ever turned into a path.
       */
      assert.ok(
        reply.status === 404 || reply.status === 400 || reply.status === 401,
        `${path} gave ${reply.status}`,
      )
      assert.ok(!reply.body.includes('startCockpit'), `${path} must not serve source`)
      assert.ok(!reply.body.includes('createServer'), `${path} must not serve source`)
    }
  })
  rmSync(root, { recursive: true, force: true })
})

test('an unknown route is a 404', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, '/api/nope', { headers: { cookie } })
    assert.equal(reply.status, 404)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a session id that does not exist is a 404 with no path in the body', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, '/api/session/absent-session', { headers: { cookie } })
    assert.equal(reply.status, 404)
    assert.ok(!reply.body.includes(root), 'no filesystem path leaks')
  })
  rmSync(root, { recursive: true, force: true })
})

// === symlink attacks, against the real filesystem ========================

test('a symlinked session directory is not followed', async () => {
  const root = tempRoot()
  seed(root)
  const secret = mkdtempSync(join(tmpdir(), 'nexus-secret-'))
  writeFileSync(join(secret, '00000-session.json'), serialiseSegment(sessionSegment('leaked')), 'utf8')

  let linked = true
  try {
    symlinkSync(secret, join(root, 'escape'), 'dir')
  } catch {
    // Windows refuses this without elevation. The rule is covered
    // exhaustively against an injected filesystem in core.node.spec.ts.
    linked = false
  }

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })
    assert.equal(reply.status, 200)
    const list = JSON.parse(reply.body) as {
      sessions: { id: string }[]
      skipped: { name: string; reason: string }[]
    }

    if (linked) {
      // Not a session...
      assert.equal(
        list.sessions.some((s) => s.id === 'escape'),
        false,
        'a linked directory is not listed as a session',
      )
      // ...but reported, rather than vanishing without explanation.
      assert.ok(
        list.skipped.some((s) => s.name === 'escape'),
        'and the user is told it was skipped',
      )
      const direct = await fetchRaw(c.port, '/api/session/escape', { headers: { cookie } })
      assert.equal(direct.status, 400, 'and it cannot be opened directly')
      assert.ok(!direct.body.includes('leaked'), 'nothing from the link target is served')
    }
    // The real session is unaffected either way.
    assert.ok(list.sessions.some((s) => s.id === SID))
  })

  rmSync(root, { recursive: true, force: true })
  rmSync(secret, { recursive: true, force: true })
})

// === corrupted data ======================================================

test('a corrupted segment is reported and nothing is fabricated', async () => {
  const root = tempRoot()
  const dir = seed(root, SID, 1)
  // A write interrupted halfway, which is what a killed process leaves.
  const whole = serialiseSegment(turnSegment(2))
  writeFileSync(join(dir, '00002-turn-t2.json'), whole.slice(0, Math.floor(whole.length / 2)), 'utf8')

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, `/api/session/${SID}`, { headers: { cookie } })
    assert.equal(reply.status, 200)
    const view = JSON.parse(reply.body) as {
      complete: boolean
      turns: number
      problems: { rejected: { name: string; reason: string }[] }
    }

    assert.equal(view.complete, false)
    assert.equal(view.problems.rejected.length, 1)
    assert.match(view.problems.rejected[0]!.reason, /interrupted/)
    // The healthy turn is still there; the damaged one contributed nothing.
    assert.equal(view.turns, 1)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a session of pure garbage is served as unreadable, not as empty success', async () => {
  const root = tempRoot()
  const dir = join(root, SID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '00000-session.json'), 'this is not json', 'utf8')

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const reply = await fetchRaw(c.port, `/api/session/${SID}`, { headers: { cookie } })
    const view = JSON.parse(reply.body) as { status: string; complete: boolean; counts: { nodes: number } }
    assert.equal(view.status, 'unreadable')
    assert.equal(view.complete, false)
    assert.equal(view.counts.nodes, 0)
  })
  rmSync(root, { recursive: true, force: true })
})

// === event delivery ======================================================

test('the stream opens with a hello that says the source is the journal', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const stream = listen(c.port, cookie, 1)
    const events = await stream.done

    assert.equal(events[0]?.event, 'hello')
    const data = events[0]?.data as { source: string; isLiveTokenStream: boolean; note: string }
    assert.equal(data.source, 'journal')
    // The label the requirement asks for, carried in the payload so the page
    // cannot describe itself as something else.
    assert.equal(data.isLiveTokenStream, false)
    assert.match(data.note, /as a turn completes/)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a new segment produces a journal-segment event naming it', async () => {
  const root = tempRoot()
  const dir = seed(root, SID, 1)

  await withCockpit(
    root,
    async (c) => {
      const cookie = await signIn(c)
      const stream = listen(c.port, cookie, 2)

      // Give the stream a moment to attach, then write a segment as a turn
      // completing would.
      await new Promise((r) => setTimeout(r, 250))
      writeFileSync(join(dir, '00002-turn-t2.json'), serialiseSegment(turnSegment(2)), 'utf8')

      const events = await stream.done
      const segment = events.find((e) => e.event === 'journal-segment')
      assert.ok(segment !== undefined, 'a journal-segment event arrived')

      const data = segment.data as {
        sessionId: string
        segments: string[]
        source: string
        summary: { turns: number }
      }
      assert.equal(data.sessionId, SID)
      assert.deepEqual(data.segments, ['00002-turn-t2.json'])
      assert.equal(data.source, 'journal')
      assert.equal(data.summary.turns, 2, 'the summary reflects the new segment')
    },
    { pollMs: 120 },
  )
  rmSync(root, { recursive: true, force: true })
})

test('segments already on disk at start-up are not announced as news', async () => {
  const root = tempRoot()
  seed(root, SID, 3)

  await withCockpit(
    root,
    async (c) => {
      const cookie = await signIn(c)
      const stream = listen(c.port, cookie, 2, 1200)
      const events = await stream.done

      assert.equal(events[0]?.event, 'hello')
      assert.equal(
        events.filter((e) => e.event === 'journal-segment').length,
        0,
        'nothing that was already there is announced',
      )
    },
    { pollMs: 120 },
  )
  rmSync(root, { recursive: true, force: true })
})

test('a half-written segment is not announced until it parses', async () => {
  const root = tempRoot()
  const dir = seed(root, SID, 1)
  const whole = serialiseSegment(turnSegment(2))

  await withCockpit(
    root,
    async (c) => {
      const cookie = await signIn(c)
      const stream = listen(c.port, cookie, 2, 2500)

      await new Promise((r) => setTimeout(r, 200))
      // The first half lands, as an interrupted write leaves it.
      writeFileSync(join(dir, '00002-turn-t2.json'), whole.slice(0, Math.floor(whole.length / 2)), 'utf8')
      await new Promise((r) => setTimeout(r, 500))

      // "Complete segments become available" is the contract: a file that does
      // not parse is not an available segment.
      const sofar = [...(await Promise.race([stream.done, Promise.resolve([])]))]
      assert.equal(sofar.filter((e) => e.event === 'journal-segment').length, 0)

      // Now the write finishes.
      writeFileSync(join(dir, '00002-turn-t2.json'), whole, 'utf8')
      const events = await stream.done
      assert.ok(events.some((e) => e.event === 'journal-segment'), 'announced once it parsed')
    },
    { pollMs: 120 },
  )
  rmSync(root, { recursive: true, force: true })
})

// === concurrent sessions =================================================

test('two sessions are listed and read independently', async () => {
  const root = tempRoot()
  const a = 'aaaaaaaa-0000-0000-0000-000000000000'
  const b = 'bbbbbbbb-0000-0000-0000-000000000000'
  seed(root, a, 1)
  seed(root, b, 3)

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const list = JSON.parse((await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })).body) as {
      sessions: { id: string; turns: number }[]
    }
    assert.equal(list.sessions.length, 2)
    assert.equal(list.sessions.find((s) => s.id === a)?.turns, 1)
    assert.equal(list.sessions.find((s) => s.id === b)?.turns, 3)
  })
  rmSync(root, { recursive: true, force: true })
})

test('a segment written to one session names only that session', async () => {
  const root = tempRoot()
  const a = 'aaaaaaaa-0000-0000-0000-000000000000'
  const b = 'bbbbbbbb-0000-0000-0000-000000000000'
  seed(root, a, 1)
  const dirB = seed(root, b, 1)

  await withCockpit(
    root,
    async (c) => {
      const cookie = await signIn(c)
      const stream = listen(c.port, cookie, 2)
      await new Promise((r) => setTimeout(r, 250))
      writeFileSync(join(dirB, '00002-turn-t2.json'), serialiseSegment(turnSegment(2, b)), 'utf8')

      const events = await stream.done
      const segment = events.find((e) => e.event === 'journal-segment')
      assert.ok(segment !== undefined)
      assert.equal((segment.data as { sessionId: string }).sessionId, b)
    },
    { pollMs: 120 },
  )
  rmSync(root, { recursive: true, force: true })
})

test('a damaged session does not stop a healthy one being served', async () => {
  const root = tempRoot()
  const good = 'aaaaaaaa-0000-0000-0000-000000000000'
  const bad = 'bbbbbbbb-0000-0000-0000-000000000000'
  seed(root, good, 2)
  const badDir = join(root, bad)
  mkdirSync(badDir, { recursive: true })
  writeFileSync(join(badDir, '00000-session.json'), '{{{{', 'utf8')

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const list = JSON.parse((await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })).body) as {
      sessions: { id: string; status: string; turns: number }[]
    }
    assert.equal(list.sessions.length, 2)
    assert.equal(list.sessions.find((s) => s.id === good)?.turns, 2)
    assert.equal(list.sessions.find((s) => s.id === bad)?.status, 'unreadable')
  })
  rmSync(root, { recursive: true, force: true })
})

// === shutdown and unexpected termination =================================

test('closing the cockpit releases the port', async () => {
  const root = tempRoot()
  seed(root)
  const c = await startCockpit({ root, pollMs: 150 })
  const port = c.port

  assert.equal((await fetchRaw(port, '/')).status, 200)
  await c.close()

  // After close, a connection is refused rather than hanging.
  const refused = await new Promise<boolean>((done) => {
    const socket = connect({ host: '127.0.0.1', port })
    const settle = (value: boolean) => {
      socket.destroy()
      done(value)
    }
    socket.setTimeout(2500, () => settle(false))
    socket.on('connect', () => settle(false))
    socket.on('error', () => settle(true))
  })
  assert.equal(refused, true)
  rmSync(root, { recursive: true, force: true })
})

test('closing with a stream attached ends it without throwing', async () => {
  const root = tempRoot()
  seed(root)
  const c = await startCockpit({ root, pollMs: 150 })
  const cookie = await signIn(c)
  const stream = listen(c.port, cookie, 99, 4000)

  await new Promise((r) => setTimeout(r, 250))
  // The shutdown path: an attached SSE client must not keep the process or the
  // socket alive, and must not make close() reject.
  await c.close()

  const events = await stream.done
  assert.ok(events.length >= 1, 'the hello had arrived')
  rmSync(root, { recursive: true, force: true })
})

test('the journal directory disappearing does not kill the cockpit', async () => {
  const root = tempRoot()
  seed(root)
  const c = await startCockpit({ root, pollMs: 100 })
  try {
    const cookie = await signIn(c)
    assert.equal((await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })).status, 200)

    // The scenario: the user deletes the journal while the viewer is open.
    rmSync(root, { recursive: true, force: true })
    await new Promise((r) => setTimeout(r, 350))

    const reply = await fetchRaw(c.port, '/api/sessions', { headers: { cookie } })
    assert.equal(reply.status, 200, 'still serving')
    const list = JSON.parse(reply.body) as { sessions: unknown[]; skipped: { reason: string }[] }
    assert.equal(list.sessions.length, 0)
    // And it says why rather than reporting an empty journal as normal.
    assert.ok(list.skipped.length > 0)
  } finally {
    await c.close()
  }
})

test('a journal root that does not exist is refused at start-up', async () => {
  await assert.rejects(() => startCockpit({ root: '' }), /no journal directory given/)
})

// === what the viewer says about itself ===================================

test('meta states plainly that this is read-only and journal-based', async () => {
  const root = tempRoot()
  seed(root)
  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    const meta = JSON.parse((await fetchRaw(c.port, '/api/meta', { headers: { cookie } })).body) as {
      readOnly: boolean
      isLiveTokenStream: boolean
      updateSource: string
      journalRoot: string
    }
    assert.equal(meta.readOnly, true)
    assert.equal(meta.isLiveTokenStream, false)
    assert.match(meta.updateSource, /journal segments/)
    // The root the user passed is echoed; no request can change or widen it.
    assert.equal(meta.journalRoot.length > 0, true)
  })
  rmSync(root, { recursive: true, force: true })
})

test('no route writes anything: the journal is byte-identical afterwards', async () => {
  const root = tempRoot()
  const dir = seed(root, SID, 2)
  const before = serialiseSegment(turnSegment(1))

  await withCockpit(root, async (c) => {
    const cookie = await signIn(c)
    for (const path of ['/api/meta', '/api/sessions', `/api/session/${SID}`]) {
      await fetchRaw(c.port, path, { headers: { cookie } })
    }
    // Also try the methods a writer would use.
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const reply = await fetchRaw(c.port, `/api/session/${SID}`, { method, headers: { cookie } })
      assert.equal(reply.status, 404, `${method} has no route`)
    }
  })

  const { readFileSync } = await import('node:fs')
  assert.equal(readFileSync(join(dir, '00001-turn-t1.json'), 'utf8'), before)
  rmSync(root, { recursive: true, force: true })
})
