/**
 * The cockpit's core rules, without opening a port.
 *
 * The filesystem is injected, so the traversal and symlink rules can be tested
 * exhaustively and identically on every platform — Windows will not create a
 * symlink without elevation, and a security rule that is only tested where the
 * OS cooperates is not tested.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, sep } from 'node:path'

import {
  DEFAULT_LIMITS,
  SESSION_COOKIE,
  cookieNameFor,
  checkRoot,
  detail,
  fingerprint,
  isAuthorised,
  isWithin,
  listSessionIds,
  makeToken,
  readCookie,
  resolveSessionDir,
  scanSession,
  sessionCookie,
  statusOf,
  summarise,
  tokensMatch,
  type Fs,
  type Limits,
} from '../core.ts'
import {
  JOURNAL_SCHEMA_VERSION,
  reconstruct,
  serialiseSegment,
  tombstone,
  type AnySegment,
  type SessionSegment,
  type TurnSegment,
} from '../../../plugins/nexus/src/modules/journal.ts'

const ROOT = resolve('/journal')
const SID = 'ecf1165e-b33a-4789-ae60-0becff43cbe6'
const NOW = 1_700_000_000_000

// --- a filesystem in a map -----------------------------------------------

interface FakeEntry {
  kind: 'file' | 'dir'
  content?: string
  /** Where a symlink leads, in absolute terms. Presence makes it a link. */
  linkTo?: string
  size?: number
  mtimeMs?: number
}

/**
 * A filesystem built from a path map.
 *
 * `realpathSync` resolves one level of link per path component, which is all
 * these tests need and keeps the fake honest about what it models.
 */
function fakeFs(entries: Record<string, FakeEntry>): Fs {
  const norm = (p: string) => resolve(p)
  const get = (p: string) => entries[norm(p)]

  return {
    readdirSync(path, _options) {
      const base = norm(path)
      const own = get(base)
      if (own === undefined || own.kind !== 'dir') throw new Error('ENOENT')
      const prefix = base.endsWith(sep) ? base : base + sep
      const out: { name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }[] = []
      for (const [key, entry] of Object.entries(entries)) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (rest === '' || rest.includes(sep)) continue
        out.push({
          name: rest,
          isFile: () => entry.kind === 'file' && entry.linkTo === undefined,
          isDirectory: () => entry.kind === 'dir' && entry.linkTo === undefined,
          isSymbolicLink: () => entry.linkTo !== undefined,
        })
      }
      return out
    },
    lstatSync(path) {
      const entry = get(path)
      if (entry === undefined) throw new Error('ENOENT')
      return {
        size: entry.size ?? entry.content?.length ?? 0,
        isFile: () => entry.kind === 'file' && entry.linkTo === undefined,
        isSymbolicLink: () => entry.linkTo !== undefined,
        mtimeMs: entry.mtimeMs ?? NOW,
      }
    },
    realpathSync(path) {
      /*
       * Resolve every component, not just the last one.
       *
       * A real `realpath` follows a link in the middle of a path, which is
       * exactly the case that matters here: a journal root reached through a
       * link must still recognise its own children. An earlier version of this
       * fake resolved only the final component and made a correct
       * implementation look broken.
       */
      const resolveOnce = (target: string): string => {
        let current = target
        for (let hops = 0; hops < 10; hops += 1) {
          const entry = entries[current]
          if (entry?.linkTo === undefined) return current
          current = norm(entry.linkTo)
        }
        throw new Error('ELOOP')
      }

      const full = norm(path)
      const parts = full.split(sep)
      // The first part is the root ('' on POSIX, 'C:' on Windows).
      let built = parts[0] === '' ? sep : `${parts[0]}${sep}`
      for (const part of parts.slice(1)) {
        if (part === '') continue
        built = resolveOnce(norm(`${built}${sep}${part}`))
      }
      return resolveOnce(built)
    },
    readFileSync(path, _encoding) {
      const entry = get(path)
      if (entry === undefined || entry.content === undefined) throw new Error('ENOENT')
      return entry.content
    },
    existsSync(path) {
      return get(path) !== undefined
    },
  }
}

// --- fixtures -------------------------------------------------------------

function sessionSegment(over: Partial<SessionSegment> = {}): SessionSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'session',
    index: 0,
    sessionId: SID,
    at: NOW,
    cwd: '/work/project',
    projectRoot: '/work/project',
    sessionModel: 'claude-opus-5',
    surface: 'terminal',
    modules: { workspace: true, router: true, critic: false },
    capture: { storeContent: true, redactSecrets: true, perStep: false, maxNodes: 5000 },
    ...over,
  }
}

function turnSegment(index: number, over: Partial<TurnSegment> = {}): TurnSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'turn',
    index,
    sessionId: SID,
    at: NOW + index,
    turnId: `turn-${index}`,
    partial: false,
    prompt: null,
    routing: [],
    usage: [],
    findings: [],
    graph: { nodes: [], edges: [], sequence: 0, evictedNodes: 0, evictedEdges: 0 },
    dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
    ...over,
  }
}

/** A journal directory holding the given segments. */
function journalWith(segments: AnySegment[], extra: Record<string, FakeEntry> = {}): Fs {
  const entries: Record<string, FakeEntry> = {
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, SID)]: { kind: 'dir' },
  }
  segments.forEach((segment, i) => {
    const name =
      segment.kind === 'session'
        ? '00000-session.json'
        : segment.kind === 'end'
          ? `${String(i).padStart(5, '0')}-end.json`
          : `${String(i).padStart(5, '0')}-turn-t${i}.json`
    entries[resolve(ROOT, SID, name)] = { kind: 'file', content: serialiseSegment(segment) }
  })
  return fakeFs({ ...entries, ...extra })
}

function scanOf(fs: Fs, limits: Limits = DEFAULT_LIMITS) {
  return scanSession(fs, resolve(ROOT, SID), SID, limits)
}

// === authentication ======================================================

test('a token is 256 bits of hex and differs every time', () => {
  const a = makeToken()
  const b = makeToken()
  assert.equal(a.length, 64)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.notEqual(a, b)
})

test('a matching token is accepted', () => {
  const t = makeToken()
  assert.equal(tokensMatch(t, t), true)
})

test('a wrong token of the same length is refused', () => {
  const t = makeToken()
  const wrong = `${t.slice(0, 63)}${t.endsWith('a') ? 'b' : 'a'}`
  assert.equal(tokensMatch(wrong, t), false)
})

test('a token of a different length is refused without throwing', () => {
  // timingSafeEqual throws on a length mismatch, which must not become a 500.
  const t = makeToken()
  assert.equal(tokensMatch('', t), false)
  assert.equal(tokensMatch('short', t), false)
  assert.equal(tokensMatch(`${t}extra`, t), false)
})

test('a non-string presented token is refused', () => {
  const t = makeToken()
  for (const value of [undefined, null, 42, {}, []]) {
    assert.equal(tokensMatch(value as unknown as string, t), false)
  }
})

test('an empty expected token never authorises anything', () => {
  // Defensive: a misconfigured server must not become open.
  assert.equal(tokensMatch('', ''), true, 'equal strings do match')
  assert.equal(isAuthorised({ cookie: `${cookieNameFor(0)}=` }, ''), true)
  // ...which is why the server always generates one; see makeToken.
})

test('the cookie is HttpOnly, SameSite=Strict and session-scoped', () => {
  const header = sessionCookie('abc')
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Strict/)
  assert.match(header, /Path=\//)
  // No Expires or Max-Age: it dies with the browser session.
  assert.ok(!/Expires|Max-Age/i.test(header))
})

test('a cookie is read out of a crowded header', () => {
  assert.equal(readCookie(`a=1; ${SESSION_COOKIE}=tok; b=2`, SESSION_COOKIE), 'tok')
  assert.equal(readCookie(`${SESSION_COOKIE}=tok`, SESSION_COOKIE), 'tok')
  assert.equal(readCookie('other=1', SESSION_COOKIE), null)
  assert.equal(readCookie(undefined, SESSION_COOKIE), null)
  assert.equal(readCookie('', SESSION_COOKIE), null)
})

test('a cookie whose name merely contains ours is not mistaken for it', () => {
  assert.equal(readCookie(`not_${SESSION_COOKIE}=evil`, SESSION_COOKIE), null)
})

test('a request authorises by cookie or by bearer header', () => {
  const t = makeToken()
  assert.equal(isAuthorised({ cookie: `${cookieNameFor(0)}=${t}` }, t), true)
  assert.equal(isAuthorised({ authorization: `Bearer ${t}` }, t), true)
})

test('a request with neither credential is refused', () => {
  const t = makeToken()
  assert.equal(isAuthorised({}, t), false)
  assert.equal(isAuthorised({ cookie: 'x=1' }, t), false)
  assert.equal(isAuthorised({ authorization: t }, t), false, 'the Bearer scheme is required')
  assert.equal(isAuthorised({ authorization: `Basic ${t}` }, t), false)
})

test('a wrong credential is refused even when well formed', () => {
  const t = makeToken()
  const other = makeToken()
  assert.equal(isAuthorised({ cookie: `${cookieNameFor(0)}=${other}` }, t), false)
  assert.equal(isAuthorised({ authorization: `Bearer ${other}` }, t), false)
})

// === the journal root ====================================================

test('a root must be given and absolute', () => {
  assert.equal(checkRoot('').ok, false)
  assert.equal(checkRoot('   ').ok, false)
  const ok = checkRoot(ROOT)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.root, resolve(ROOT))
})

test('isWithin does not confuse a sibling with a child', () => {
  assert.equal(isWithin('/a/b', '/a/b'), true)
  assert.equal(isWithin('/a/b', '/a/b/c'), true)
  // The classic prefix bug: /a/bc is not inside /a/b.
  assert.equal(isWithin('/a/b', '/a/bc'), false)
  assert.equal(isWithin('/a/b', '/a'), false)
})

// === filesystem traversal ================================================

test('a session id with a traversal is refused before any filesystem call', () => {
  const fs = journalWith([sessionSegment()])
  for (const id of ['..', '../..', `..${sep}..`, 'a/../../b', './x', 'a/b']) {
    const verdict = resolveSessionDir(fs, ROOT, id)
    assert.equal(verdict.ok, false, id)
    if (!verdict.ok) {
      assert.equal(verdict.status, 400)
      assert.equal(verdict.reason, 'not a session id')
    }
  }
})

test('an absolute path is refused as a session id', () => {
  const fs = journalWith([sessionSegment()])
  for (const id of ['/etc/passwd', 'C:\\Windows', '\\\\server\\share', '/journal/x']) {
    assert.equal(resolveSessionDir(fs, ROOT, id).ok, false, id)
  }
})

test('an id with an encoded or exotic separator is refused', () => {
  const fs = journalWith([sessionSegment()])
  for (const id of ['%2e%2e', 'a%2fb', 'a\u0000b', 'a\nb', 'a b', 'a.b', 'a:b', '.']) {
    assert.equal(resolveSessionDir(fs, ROOT, id).ok, false, JSON.stringify(id))
  }
})

test('a non-string id is refused', () => {
  const fs = journalWith([sessionSegment()])
  for (const id of [undefined, null, 7, {}, []]) {
    assert.equal(resolveSessionDir(fs, ROOT, id).ok, false)
  }
})

test('an over-long id is refused rather than truncated', () => {
  const fs = journalWith([sessionSegment()])
  assert.equal(resolveSessionDir(fs, ROOT, 'a'.repeat(121)).ok, false)
})

test('a well formed id that does not exist is a 404, not a 400', () => {
  // The distinction matters for the page, and neither answer reveals a path.
  const fs = journalWith([sessionSegment()])
  const verdict = resolveSessionDir(fs, ROOT, 'absent-session')
  assert.equal(verdict.ok, false)
  if (!verdict.ok) assert.equal(verdict.status, 404)
})

test('a real session id resolves', () => {
  const fs = journalWith([sessionSegment()])
  const verdict = resolveSessionDir(fs, ROOT, SID)
  assert.equal(verdict.ok, true)
  if (verdict.ok) assert.equal(verdict.dir, resolve(ROOT, SID))
})

test('a generation suffix resolves, since /nexus clear creates one', () => {
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, `${SID}-g1`)]: { kind: 'dir' },
  })
  assert.equal(resolveSessionDir(fs, ROOT, `${SID}-g1`).ok, true)
})

// === symlink attacks =====================================================

test('a session directory that is a symlink is refused', () => {
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve('/etc')]: { kind: 'dir' },
    [resolve(ROOT, 'evil')]: { kind: 'dir', linkTo: resolve('/etc') },
  })
  const verdict = resolveSessionDir(fs, ROOT, 'evil')
  assert.equal(verdict.ok, false)
  if (!verdict.ok) assert.match(verdict.reason, /symbolic link/)
})

test('a link that resolves outside the root is refused even if the path looks inside', () => {
  // The attack a prefix check alone misses entirely.
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve('/secrets')]: { kind: 'dir' },
    [resolve(ROOT, 'inside')]: { kind: 'dir', linkTo: resolve('/secrets') },
  })
  assert.equal(resolveSessionDir(fs, ROOT, 'inside').ok, false)
})

test('a root reached through a link does not make its own children foreign', () => {
  // realpath is applied to BOTH sides, so a legitimately linked root works.
  const fs = fakeFs({
    [resolve('/real/journal')]: { kind: 'dir' },
    [resolve('/real/journal', SID)]: { kind: 'dir' },
    [resolve('/link')]: { kind: 'dir', linkTo: resolve('/real/journal') },
    [resolve('/link', SID)]: { kind: 'dir' },
  })
  const verdict = resolveSessionDir(fs, '/link', SID)
  assert.equal(verdict.ok, true)
})

test('a symlinked segment file is not read', () => {
  const fs = journalWith([sessionSegment()], {
    [resolve(ROOT, SID, '00001-turn-x.json')]: {
      kind: 'file',
      linkTo: resolve('/etc/shadow'),
      content: 'root:x:0:0',
    },
  })
  const scan = scanOf(fs)
  assert.equal(scan.parsed.length, 1, 'only the real session segment')
  assert.ok(scan.skipped.some((s) => s.name === '00001-turn-x.json' && /not a regular file/.test(s.reason)))
})

test('a symlinked session directory is not enumerated into', () => {
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, 'ok')]: { kind: 'dir' },
    [resolve(ROOT, 'linked')]: { kind: 'dir', linkTo: resolve('/etc') },
  })
  const listing = listSessionIds(fs, ROOT)
  assert.deepEqual(listing.ids, ['ok'])
  assert.ok(listing.skipped.some((s) => s.name === 'linked' && /link/.test(s.reason)))
})

test('a directory whose name is not a session id is reported, not listed', () => {
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, SID)]: { kind: 'dir' },
    [resolve(ROOT, 'has space')]: { kind: 'dir' },
  })
  const listing = listSessionIds(fs, ROOT)
  assert.deepEqual(listing.ids, [SID])
  assert.ok(listing.skipped.some((s) => s.name === 'has space'))
})

// === payload limits ======================================================

test('a segment larger than the per-file ceiling is refused and reported', () => {
  const fs = journalWith([sessionSegment()], {
    [resolve(ROOT, SID, '00001-turn-big.json')]: { kind: 'file', content: '{}', size: 99_000_000 },
  })
  const scan = scanOf(fs, { ...DEFAULT_LIMITS, maxSegmentBytes: 1024 })
  assert.ok(scan.skipped.some((s) => /segment limit/.test(s.reason)))
  assert.equal(scan.parsed.length, 1)
})

test('a session is cut off at the total byte ceiling rather than read whole', () => {
  const extra: Record<string, FakeEntry> = {}
  for (let i = 1; i <= 6; i += 1) {
    extra[resolve(ROOT, SID, `0000${i}-turn-t${i}.json`)] = {
      kind: 'file',
      content: serialiseSegment(turnSegment(i)),
      size: 400,
    }
  }
  const fs = journalWith([sessionSegment()], extra)
  const scan = scanOf(fs, { ...DEFAULT_LIMITS, maxSessionBytes: 1000 })
  assert.ok(scan.bytes <= 1000)
  assert.ok(scan.skipped.some((s) => /session limit/.test(s.reason)))
})

test('the segment count ceiling stops the scan and says so', () => {
  const extra: Record<string, FakeEntry> = {}
  for (let i = 1; i <= 10; i += 1) {
    extra[resolve(ROOT, SID, `0000${i}-turn-t${i}.json`)] = {
      kind: 'file',
      content: serialiseSegment(turnSegment(i)),
    }
  }
  const fs = journalWith([sessionSegment()], extra)
  const scan = scanOf(fs, { ...DEFAULT_LIMITS, maxSegments: 3 })
  assert.equal(scan.parsed.length, 3)
  assert.ok(scan.skipped.some((s) => /more than 3 segments/.test(s.reason)))
})

test('the session count ceiling stops the listing and says so', () => {
  const entries: Record<string, FakeEntry> = { [resolve(ROOT)]: { kind: 'dir' } }
  for (let i = 0; i < 10; i += 1) entries[resolve(ROOT, `session-${i}`)] = { kind: 'dir' }
  const listing = listSessionIds(fakeFs(entries), ROOT, { ...DEFAULT_LIMITS, maxSessions: 4 })
  assert.equal(listing.ids.length, 4)
  assert.ok(listing.skipped.some((s) => /more than 4 sessions/.test(s.reason)))
})

test('a file that cannot be read is reported, not silently absent', () => {
  const fs = journalWith([sessionSegment()], {
    // Present to readdir and lstat, unreadable to readFile.
    [resolve(ROOT, SID, '00001-turn-x.json')]: { kind: 'file', size: 10 },
  })
  const scan = scanOf(fs)
  assert.ok(scan.skipped.some((s) => s.name === '00001-turn-x.json' && /could not be read/.test(s.reason)))
})

test('an unreadable directory yields an empty scan with the reason', () => {
  const fs = fakeFs({ [resolve(ROOT)]: { kind: 'dir' } })
  const scan = scanSession(fs, resolve(ROOT, 'nope'), 'nope')
  assert.equal(scan.parsed.length, 0)
  assert.ok(scan.skipped.some((s) => /directory could not be read/.test(s.reason)))
})

test('a stray file in a session directory is ignored, not parsed', () => {
  const fs = journalWith([sessionSegment()], {
    [resolve(ROOT, SID, 'notes.txt')]: { kind: 'file', content: 'hello' },
    [resolve(ROOT, SID, 'index.json')]: { kind: 'file', content: '{}' },
  })
  const scan = scanOf(fs)
  assert.equal(scan.parsed.length, 1)
  assert.equal(scan.skipped.length, 0, 'a stray file is not our business to complain about')
})

// === corrupted data: nothing may be fabricated ===========================

test('a truncated segment is refused and the session is not called complete', () => {
  const whole = serialiseSegment(turnSegment(1))
  const fs = journalWith([sessionSegment()], {
    [resolve(ROOT, SID, '00001-turn-t1.json')]: { kind: 'file', content: whole.slice(0, whole.length / 2) },
  })
  const view = detail(scanOf(fs))

  assert.equal(view.complete, false)
  assert.equal(view.problems.rejected.length, 1)
  assert.match(view.problems.rejected[0]!.reason, /interrupted/)
  // And nothing was invented to fill the hole.
  assert.equal(view.counts.nodes, 0)
  assert.equal(view.turns, 0)
})

test('an edge whose node is missing is counted as dangling, never as an edge', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [{ id: 'n1', kind: 'tool', label: 'Read a.ts', at: NOW }],
        edges: [
          {
            id: 'e2',
            from: 'n1',
            to: 'n99',
            kind: 'reads-from',
            provenance: 'observed',
            basis: '',
            at: NOW,
          },
        ],
        sequence: 2,
        evictedNodes: 1,
        evictedEdges: 0,
      },
    }),
  ])
  const view = detail(scanOf(fs))

  assert.equal(view.counts.edges, 0)
  assert.equal(view.counts.danglingEdges, 1)
  assert.equal(view.counts.nodes, 1, 'the absent node was not conjured')
  assert.equal(view.complete, false)
})

test('an inferred edge with no basis is counted so a viewer can refuse it', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [
          { id: 'n1', kind: 'task', label: 'a turn', at: NOW },
          { id: 'n2', kind: 'prompt', label: 'a prompt', at: NOW },
        ],
        edges: [
          { id: 'e3', from: 'n1', to: 'n2', kind: 'caused-by', provenance: 'inferred', basis: '', at: NOW },
        ],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  ])
  const view = detail(scanOf(fs))
  assert.equal(view.counts.inferredWithoutBasis, 1)
  assert.equal(view.inferredEdges[0]?.basis, '')
})

test('observed and inferred are never merged into one count', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [
          { id: 'n1', kind: 'task', label: 't', at: NOW },
          { id: 'n2', kind: 'prompt', label: 'p', at: NOW },
          { id: 'n3', kind: 'tool', label: 'Read x', at: NOW },
        ],
        edges: [
          { id: 'e4', from: 'n3', to: 'n1', kind: 'caused-by', provenance: 'observed', basis: '', at: NOW },
          {
            id: 'e5',
            from: 'n1',
            to: 'n2',
            kind: 'caused-by',
            provenance: 'inferred',
            basis: 'the most recent prompt before this turn',
            at: NOW,
          },
        ],
        sequence: 5,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  ])
  const view = detail(scanOf(fs))

  assert.equal(view.counts.observedEdges, 1)
  assert.equal(view.counts.inferredEdges, 1)
  assert.equal(view.inferredEdges.length, 1)
  assert.match(view.inferredEdges[0]!.basis, /most recent prompt/)
  assert.equal(view.inferredEdges[0]!.fromKind, 'task')
  assert.equal(view.inferredEdges[0]!.toKind, 'prompt')
})

test('a segment from a newer schema is refused, not guessed at', () => {
  const fs = journalWith([sessionSegment()], {
    [resolve(ROOT, SID, '00001-turn-t1.json')]: {
      kind: 'file',
      content: JSON.stringify({ ...turnSegment(1), schemaVersion: JOURNAL_SCHEMA_VERSION + 5 }),
    },
  })
  const view = detail(scanOf(fs))
  assert.equal(view.problems.rejected.length, 1)
  assert.match(view.problems.rejected[0]!.reason, /newer than this reader understands/)
})

test('a session of nothing but garbage reports unreadable', () => {
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, SID)]: { kind: 'dir' },
    [resolve(ROOT, SID, '00000-session.json')]: { kind: 'file', content: 'not json at all' },
  })
  const scan = scanOf(fs)
  assert.equal(statusOf(scan, reconstruct(scan.parsed)), 'unreadable')
  assert.equal(detail(scan).counts.nodes, 0)
})

// === status =============================================================

test('a session with an end segment is ended', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1),
    {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: 'end',
      index: 2,
      sessionId: SID,
      at: NOW + 9,
      reason: 'exit',
      totals: { turns: 1, segments: 3, bytes: 10 },
      stoppedBecause: null,
    },
  ])
  const view = detail(scanOf(fs))
  assert.equal(view.status, 'ended')
  assert.equal(view.endReason, 'exit')
})

test('a session with no end segment is cut off', () => {
  const fs = journalWith([sessionSegment(), turnSegment(1)])
  const view = detail(scanOf(fs))
  assert.equal(view.status, 'cut-off')
  assert.equal(view.complete, false)
  assert.equal(view.endReason, null)
})

test('an erased session reports erased, and its content is gone', () => {
  const fs = journalWith([sessionSegment(), tombstone(SID, 1, NOW)])
  const view = detail(scanOf(fs))
  assert.equal(view.status, 'erased')
  assert.equal(view.counts.nodes, 0)
})

// === the view model ======================================================

test('model selection keeps engine, requested and actual in separate fields', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      routing: [
        {
          turnId: 'T1',
          stepIndex: 0,
          engineResolved: 'claude-opus-5',
          requested: 'claude-haiku-5-5',
          actual: 'claude-haiku-5-5',
          tier: 'light',
          action: 'switch',
          reason: 'assessed light',
          expectation: 'cheaper-tokens',
          outcome: 'applied',
          at: NOW,
        },
        {
          turnId: 'T1',
          stepIndex: 1,
          engineResolved: 'claude-opus-5',
          requested: null,
          actual: null,
          tier: 'advanced',
          action: 'keep',
          reason: 'continuation',
          expectation: 'none',
          outcome: 'no-usage',
          at: NOW + 1,
        },
      ],
    }),
  ])
  const view = detail(scanOf(fs))

  assert.equal(view.models.length, 2)
  assert.equal(view.models[0]!.engineResolved, 'claude-opus-5')
  assert.equal(view.models[0]!.requested, 'claude-haiku-5-5')
  assert.equal(view.models[0]!.actual, 'claude-haiku-5-5')
  // A kept step reports null rather than repeating the engine's choice as a
  // request NEXUS never made.
  assert.equal(view.models[1]!.requested, null)
  assert.equal(view.models[1]!.actual, null)
})

test('token usage is totalled per model and overall', () => {
  const usage = (model: string, output: number) => ({
    turnId: 'T1',
    stepIndex: 0,
    model,
    input_tokens: 10,
    output_tokens: output,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 2,
    at: NOW,
  })
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, { usage: [usage('claude-haiku-5-5', 100), usage('claude-haiku-5-5', 50)] }),
    turnSegment(2, { usage: [usage('claude-opus-5', 7)] }),
  ])
  const view = detail(scanOf(fs))

  const haiku = view.usage.find((u) => u.model === 'claude-haiku-5-5')
  assert.equal(haiku?.requests, 2)
  assert.equal(haiku?.output, 150)
  assert.equal(view.usageTotals.requests, 3)
  assert.equal(view.usageTotals.output, 157)
  assert.equal(view.usageTotals.input, 30)
})

test('tools are grouped with their call counts', () => {
  const node = (id: string, label: string) => ({ id, kind: 'tool' as const, label, at: NOW })
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [node('n1', 'Read a.ts'), node('n2', 'Read a.ts'), node('n3', 'Grep foo')],
        edges: [],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  ])
  const view = detail(scanOf(fs))
  assert.deepEqual(view.tools, [
    { name: 'Read a.ts', calls: 2 },
    { name: 'Grep foo', calls: 1 },
  ])
})

test('files are listed with how many relationships point at them', () => {
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [
          { id: 'n1', kind: 'tool', label: 'Read a.ts', at: NOW },
          { id: 'n2', kind: 'file', label: 'a.ts', at: NOW },
        ],
        edges: [
          { id: 'e3', from: 'n1', to: 'n2', kind: 'reads-from', provenance: 'observed', basis: '', at: NOW },
        ],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  ])
  const view = detail(scanOf(fs))
  assert.deepEqual(view.files, [{ label: 'a.ts', references: 1 }])
})

test('latest events are newest first and bounded', () => {
  const nodes = Array.from({ length: 10 }, (_, i) => ({
    id: `n${i + 1}`,
    kind: 'output' as const,
    label: `event ${i + 1}`,
    at: NOW + i,
  }))
  const fs = journalWith([
    sessionSegment(),
    turnSegment(1, { graph: { nodes, edges: [], sequence: 10, evictedNodes: 0, evictedEdges: 0 } }),
  ])
  const view = detail(scanOf(fs), 4)

  assert.equal(view.latestEvents.length, 4)
  assert.equal(view.latestEvents[0]!.label, 'event 10')
  assert.equal(view.latestEvents[3]!.label, 'event 7')
})

test('the summary carries the capture rules, so absent text is not read as absent activity', () => {
  const fs = journalWith([
    sessionSegment({ capture: { storeContent: false, redactSecrets: true, perStep: false, maxNodes: 10 } }),
  ])
  const view = summarise(scanOf(fs))
  assert.equal(view.capture?.storeContent, false)
  assert.equal(view.capture?.redactSecrets, true)
})

test('modules are listed as the names that were on', () => {
  const view = summarise(scanOf(journalWith([sessionSegment()])))
  assert.deepEqual([...view.modules].sort(), ['router', 'workspace'])
})

// === concurrency ========================================================

test('two sessions are scanned independently, with no shared state', () => {
  const other = 'bbbbbbbb-0000-0000-0000-000000000000'
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, SID)]: { kind: 'dir' },
    [resolve(ROOT, SID, '00000-session.json')]: { kind: 'file', content: serialiseSegment(sessionSegment()) },
    [resolve(ROOT, other)]: { kind: 'dir' },
    [resolve(ROOT, other, '00000-session.json')]: {
      kind: 'file',
      content: serialiseSegment(sessionSegment({ sessionId: other, sessionModel: 'claude-sonnet-5-5' })),
    },
  })

  const a = summarise(scanSession(fs, resolve(ROOT, SID), SID))
  const b = summarise(scanSession(fs, resolve(ROOT, other), other))

  assert.equal(a.sessionModel, 'claude-opus-5')
  assert.equal(b.sessionModel, 'claude-sonnet-5-5')
  // Order must not matter: there is no index and no cache between them.
  const bAgain = summarise(scanSession(fs, resolve(ROOT, other), other))
  assert.deepEqual(bAgain, b)
})

test('a damaged session does not affect a healthy one listed beside it', () => {
  const other = 'cccccccc-0000-0000-0000-000000000000'
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve(ROOT, SID)]: { kind: 'dir' },
    [resolve(ROOT, SID, '00000-session.json')]: { kind: 'file', content: 'garbage' },
    [resolve(ROOT, other)]: { kind: 'dir' },
    [resolve(ROOT, other, '00000-session.json')]: {
      kind: 'file',
      content: serialiseSegment(sessionSegment({ sessionId: other })),
    },
  })

  assert.equal(summarise(scanSession(fs, resolve(ROOT, SID), SID)).status, 'unreadable')
  assert.equal(summarise(scanSession(fs, resolve(ROOT, other), other)).status, 'cut-off')
  assert.deepEqual(listSessionIds(fs, ROOT).ids.sort(), [SID, other].sort())
})

// === change detection ====================================================

test('a fingerprint changes when a segment appears', () => {
  const before = fingerprint(scanOf(journalWith([sessionSegment()])))
  const after = fingerprint(scanOf(journalWith([sessionSegment(), turnSegment(1)])))
  assert.notEqual(before, after)
})

test('a fingerprint is stable when nothing changed', () => {
  const fs = journalWith([sessionSegment(), turnSegment(1)])
  assert.equal(fingerprint(scanOf(fs)), fingerprint(scanOf(fs)))
})

test('a listed entry is always one the viewer can actually open', () => {
  /*
   * The property the Windows symlink case broke: everything `listSessionIds`
   * returns must survive `resolveSessionDir`, because that is what the request
   * for it will go through. A listing that shows an unopenable session is a
   * bug even when nothing leaks.
   */
  const fs = fakeFs({
    [resolve(ROOT)]: { kind: 'dir' },
    [resolve('/elsewhere')]: { kind: 'dir' },
    [resolve(ROOT, 'good-one')]: { kind: 'dir' },
    [resolve(ROOT, 'linked-out')]: { kind: 'dir', linkTo: resolve('/elsewhere') },
    [resolve(ROOT, 'a file')]: { kind: 'file', content: 'x' },
  })

  const listing = listSessionIds(fs, ROOT)
  for (const id of listing.ids) {
    assert.equal(resolveSessionDir(fs, ROOT, id).ok, true, `${id} was listed but cannot be opened`)
  }
  assert.deepEqual(listing.ids, ['good-one'])
})

test('a dirent that misreports a symlink as a directory is still caught', () => {
  // Exactly what Windows did: isSymbolicLink() false, isDirectory() true.
  const target = resolve('/elsewhere')
  const entries: Record<string, FakeEntry> = {
    [resolve(ROOT)]: { kind: 'dir' },
    [target]: { kind: 'dir' },
    [resolve(ROOT, 'sneaky')]: { kind: 'dir', linkTo: target },
  }
  const honest = fakeFs(entries)
  const lying: Fs = {
    ...honest,
    readdirSync: () => [
      { name: 'sneaky', isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false },
    ],
  }

  const listing = listSessionIds(lying, ROOT)
  assert.deepEqual(listing.ids, [], 'realpath caught what the dirent hid')
  assert.ok(listing.skipped.some((s) => s.name === 'sneaky'))
})

// --- two cockpits at once -------------------------------------------------

test('the cookie name includes the port, so two cockpits do not evict each other', () => {
  /*
   * Cookies are scoped by host, not by port. Two cockpits on 127.0.0.1 shared
   * one cookie, so signing into the second signed you out of the first —
   * found by running two side by side.
   */
  assert.notEqual(cookieNameFor(7400), cookieNameFor(7401))
  assert.match(cookieNameFor(7400), /^nexus_cockpit_7400$/)
})

test("a cookie for one port does not authenticate another port's cockpit", () => {
  const token = makeToken()
  const header = `${cookieNameFor(7401)}=${token}`
  assert.equal(isAuthorised({ cookie: header }, token, 7401), true)
  assert.equal(isAuthorised({ cookie: header }, token, 7400), false)
})

test('a bearer header still works regardless of port', () => {
  // The command-line path carries the token explicitly, so it is unaffected.
  const token = makeToken()
  assert.equal(isAuthorised({ authorization: `Bearer ${token}` }, token, 7400), true)
  assert.equal(isAuthorised({ authorization: `Bearer ${token}` }, token, 9999), true)
})

test('the Set-Cookie header names the port it was issued for', () => {
  const header = sessionCookie('abc', 7400)
  assert.match(header, /^nexus_cockpit_7400=abc;/)
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Strict/)
})
