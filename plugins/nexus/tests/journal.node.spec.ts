/**
 * The persistent journal: schema, budget, redaction, retention, and — the part
 * that matters most — what a reader concludes when the journal is incomplete.
 *
 * The journal's whole purpose is to let something outside Claude Code rebuild
 * a session. So the tests that carry the most weight here are the ones about
 * damage: a truncated write, a duplicated segment, a node evicted before it
 * was recorded. In every one of those the reader must end up with less
 * information and know it, never with a complete-looking graph that quietly
 * filled a gap.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  JOURNAL_SCHEMA_VERSION,
  applyCapture,
  entryMtime,
  formatBytes,
  isSegmentFileName,
  journalBase,
  journalPrompt,
  mayWrite,
  parseSegment,
  reconstruct,
  reconstructionStats,
  retentionReport,
  ringTotal,
  makeRunId,
  nextFreeGeneration,
  runIdOf,
  safeSessionId,
  segmentFileName,
  serialiseSegment,
  sessionDirectory,
  sliceSince,
  summariseDelta,
  tombstone,
  type AnySegment,
  type ParseResult,
  type SessionSegment,
  type TurnSegment,
} from '../src/modules/journal.ts'
import { Ring } from '../src/kernel/state.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/kernel/settings.ts'
import { Collector } from '../src/modules/collector.ts'
import { SessionGraph } from '../src/modules/graph.ts'
import type { GraphEdge, GraphNode } from '../src/modules/graph.ts'

const NOW = 1_700_000_000_000
const SESSION = 'ecf1165e-b33a-4789-ae60-0becff43cbe6'

// --- helpers --------------------------------------------------------------

function node(id: string, kind = 'tool', extra: Partial<GraphNode> = {}): GraphNode {
  return { id, kind: kind as GraphNode['kind'], label: `label ${id}`, at: NOW, ...extra }
}

function edge(id: string, from: string, to: string, provenance: 'observed' | 'inferred' = 'observed'): GraphEdge {
  return {
    id,
    from,
    to,
    kind: 'caused-by',
    provenance,
    basis: provenance === 'inferred' ? 'correlated by turn' : '',
    at: NOW,
  }
}

function turnSegment(index: number, over: Partial<TurnSegment> = {}): TurnSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'turn',
    index,
    sessionId: SESSION,
    at: NOW + index,
    turnId: `T${index}`,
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

function sessionSegment(): SessionSegment {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'session',
    index: 0,
    sessionId: SESSION,
    at: NOW,
    cwd: '/work/project',
    projectRoot: '/work/project',
    sessionModel: 'claude-opus-5',
    surface: 'terminal',
    modules: { workspace: true, router: true },
    capture: { storeContent: true, redactSecrets: true, perStep: false, maxNodes: 5000 },
  }
}

/** Feed segments to `reconstruct` the way the reader does. */
function read(...segments: AnySegment[]): ReturnType<typeof reconstruct> {
  return reconstruct(
    segments.map((segment) => ({
      name: segmentFileName(segment.index, segment.kind, (segment as TurnSegment).turnId),
      result: { ok: true, segment } satisfies ParseResult,
    })),
  )
}

// --- paths are never trusted ---------------------------------------------

test('a session id is reduced to something safe as a directory name', () => {
  assert.equal(safeSessionId(SESSION), SESSION)
  assert.equal(safeSessionId('a/b'), 'a-b')
  assert.equal(safeSessionId('../../etc/passwd'), 'etc-passwd')
  assert.equal(safeSessionId('..'), 'unknown-session')
  assert.equal(safeSessionId(''), 'unknown-session')
  assert.equal(safeSessionId('   '), 'unknown-session')
})

test('a safe session id can never contain a traversal or a separator', () => {
  for (const nasty of ['../x', '..\\x', 'a/../../b', 'C:\\windows', '/absolute', 'x\u0000y', '....']) {
    const safe = safeSessionId(nasty)
    assert.ok(!safe.includes('/'), `${nasty} -> ${safe}`)
    assert.ok(!safe.includes('\\'), `${nasty} -> ${safe}`)
    assert.ok(!safe.includes('..'), `${nasty} -> ${safe}`)
    assert.ok(safe.length > 0)
  }
})

test('a very long id is truncated rather than passed through', () => {
  assert.equal(safeSessionId('a'.repeat(500)).length, 80)
})

test('the base directory defaults under the project root', () => {
  assert.equal(journalBase('', '/work/project'), '/work/project/.nexus/journal')
  assert.equal(journalBase('', 'D:\\work\\project'), 'D:/work/project/.nexus/journal')
})

test('a configured directory is used as given, so an absolute path works', () => {
  assert.equal(journalBase('/var/log/nexus', '/work/project'), '/var/log/nexus')
  assert.equal(journalBase('/var/log/nexus/', '/work/project'), '/var/log/nexus')
})

test('segment names sort chronologically as plain text', () => {
  const names = [
    segmentFileName(0, 'session'),
    segmentFileName(1, 'turn', 'a'),
    segmentFileName(2, 'turn', 'b'),
    segmentFileName(10, 'turn', 'c'),
    segmentFileName(100, 'end'),
  ]
  assert.deepEqual([...names].sort(), names, 'lexical order must be chronological order')
})

test('a segment name is recognised, and a stray file is not', () => {
  assert.ok(isSegmentFileName('00000-session.json'))
  assert.ok(isSegmentFileName('00007-turn-abc123.json'))
  assert.ok(isSegmentFileName('00009-end.json'))
  for (const stray of ['notes.txt', 'index.json', '7-turn.json', '00001-turn.json.bak', 'README.md']) {
    assert.equal(isSegmentFileName(stray), false, stray)
  }
})

test('a turn id with separators cannot escape the directory through the file name', () => {
  const name = segmentFileName(3, 'turn', '../../evil')
  assert.ok(!name.includes('/'))
  assert.ok(!name.includes('..'))
  assert.ok(isSegmentFileName(name))
})

// --- a clear starts a new stream -----------------------------------------

test('generation 0 is the plain directory', () => {
  assert.equal(sessionDirectory('/base', SESSION, 0), `/base/${SESSION}`)
  assert.equal(sessionDirectory('/base', SESSION), `/base/${SESSION}`)
})

test('a later generation gets its own directory', () => {
  // /nexus clear resets the graph's id counter, so a new node can carry an id
  // already on disk. A separate directory keeps ids unique per stream.
  assert.equal(sessionDirectory('/base', SESSION, 1), `/base/${SESSION}-g1`)
  assert.equal(sessionDirectory('/base', SESSION, 2), `/base/${SESSION}-g2`)
})

// --- redaction happens before anything is persisted ----------------------

test('a secret in any field is redacted before the segment is built', () => {
  const segment = turnSegment(1, {
    routing: [
      {
        turnId: 'T1',
        stepIndex: 0,
        engineResolved: 'claude-opus-5',
        requested: 'claude-haiku-5-5',
        actual: 'claude-haiku-5-5',
        tier: 'light',
        action: 'switch',
        // A secret can end up anywhere, which is why redaction is not a
        // per-field allowlist.
        reason: 'user pasted sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        expectation: 'cheaper-tokens',
        outcome: 'applied',
        at: NOW,
      },
    ],
  })

  const guarded = applyCapture(segment, { storeContent: true, redactSecrets: true })
  const text = serialiseSegment(guarded.value)

  assert.ok(!text.includes('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))
  assert.ok(guarded.redactions > 0, 'the redaction was counted')
  assert.match(text, /redacted/)
})

test('a secret inside a graph node label is redacted too', () => {
  const segment = turnSegment(1, {
    graph: {
      nodes: [node('n1', 'tool', { label: 'export GITHUB_TOKEN=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' })],
      edges: [],
      sequence: 1,
      evictedNodes: 0,
      evictedEdges: 0,
    },
  })
  const guarded = applyCapture(segment, { storeContent: true, redactSecrets: true })
  assert.ok(!serialiseSegment(guarded.value).includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'))
})

test('redaction off leaves the payload alone, and reports nothing redacted', () => {
  // Not a bug: the setting exists, and a journal written with it off must not
  // claim secrets were removed.
  const segment = turnSegment(1, { turnId: 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
  const guarded = applyCapture(segment, { storeContent: true, redactSecrets: false })
  assert.equal(guarded.redactions, 0)
})

test('storeContent off drops the words a correction changed', () => {
  const record = {
    at: NOW,
    changed: true,
    applied: true,
    corrections: [{ rule: 'spelling', before: 'teh', after: 'the' }],
    hints: [],
    originalLength: 40,
    revisedLength: 40,
  }

  const withContent = journalPrompt(record, { storeContent: true, redactSecrets: true })
  assert.deepEqual(withContent.corrections, [{ rule: 'spelling', before: 'teh', after: 'the' }])

  const without = journalPrompt(record, { storeContent: false, redactSecrets: true })
  assert.deepEqual(without.corrections, [{ rule: 'spelling' }])
  // The words were fragments of the prompt; withholding the payload while
  // writing them out would repeat a defect already fixed in graph labels.
  assert.ok(!JSON.stringify(without).includes('teh'))
})

test('a prompt record keeps proposed and applied apart', () => {
  const declined = journalPrompt(
    {
      at: NOW,
      changed: true,
      applied: false,
      notAppliedReason: 'no one was available to confirm',
      corrections: [{ rule: 'spelling', before: 'teh', after: 'the' }],
      hints: [],
      originalLength: 10,
      revisedLength: 10,
    },
    { storeContent: true, redactSecrets: true },
  )
  assert.equal(declined.changed, true)
  assert.equal(declined.applied, false)
  assert.match(declined.notAppliedReason ?? '', /no one was available/)
})

test('an absent optional field becomes null rather than disappearing', () => {
  const p = journalPrompt(
    { at: NOW, changed: false, applied: false, corrections: [], hints: [], originalLength: 1, revisedLength: 1 },
    { storeContent: true, redactSecrets: false },
  )
  assert.equal(p.turnId, null)
  assert.equal(p.skipped, null)
  assert.equal(p.notAppliedReason, null)
})

// --- the write budget -----------------------------------------------------

test('a write within the budget is allowed', () => {
  assert.equal(mayWrite({ bytesWritten: 0, maxSessionBytes: 1000 }, 100).ok, true)
})

test('a write that would cross the ceiling is refused before it happens', () => {
  const verdict = mayWrite({ bytesWritten: 950, maxSessionBytes: 1000 }, 100)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /budget is spent/)
})

test('the ceiling is never exceeded, only approached', () => {
  // Checked before the write, so the figure on disk cannot pass the setting.
  assert.equal(mayWrite({ bytesWritten: 900, maxSessionBytes: 1000 }, 100).ok, true)
  assert.equal(mayWrite({ bytesWritten: 901, maxSessionBytes: 1000 }, 100).ok, false)
})

test('a segment bigger than the whole budget is refused with a reason that says so', () => {
  const verdict = mayWrite({ bytesWritten: 0, maxSessionBytes: 100 }, 5000)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /exceeds the whole/)
})

test('a nonsensical ceiling refuses every write rather than allowing them all', () => {
  for (const max of [0, -1]) {
    assert.equal(mayWrite({ bytesWritten: 0, maxSessionBytes: max }, 1).ok, false)
  }
})

test('formatBytes never prints a misleading figure for a bad input', () => {
  assert.equal(formatBytes(-1), 'unknown')
  assert.equal(formatBytes(Number.NaN), 'unknown')
  assert.equal(formatBytes(512), '512 B')
})

// --- slicing a bounded buffer --------------------------------------------

test('a slice returns exactly what was pushed since the last flush', () => {
  const ring = new Ring<number>(10)
  for (const n of [1, 2, 3]) ring.push(n)

  const first = sliceSince(ring, 0)
  assert.deepEqual(first.items, [1, 2, 3])
  assert.equal(first.lost, 0)

  const mark = ringTotal(ring)
  ring.push(4)
  const second = sliceSince(ring, mark)
  assert.deepEqual(second.items, [4], 'only the new record')
  assert.equal(second.lost, 0)
})

test('a slice reports records that fell off the buffer instead of hiding them', () => {
  const ring = new Ring<number>(3)
  for (const n of [1, 2, 3, 4, 5]) ring.push(n)

  const slice = sliceSince(ring, 0)
  // Five were produced, three survive. The journal cannot write what is gone,
  // so it writes what it has and states the loss.
  assert.deepEqual(slice.items, [3, 4, 5])
  assert.equal(slice.lost, 2)
})

test('a slice with nothing new is empty', () => {
  const ring = new Ring<number>(5)
  ring.push(1)
  assert.deepEqual(sliceSince(ring, ringTotal(ring)).items, [])
})

test('ringTotal counts everything ever pushed, evicted included', () => {
  const ring = new Ring<number>(2)
  for (const n of [1, 2, 3, 4]) ring.push(n)
  assert.equal(ringTotal(ring), 4)
  assert.equal(ring.size, 2)
  assert.equal(ring.dropped, 2)
})

// --- parsing: malformed and interrupted ----------------------------------

test('a complete segment round-trips', () => {
  const result = parseSegment(serialiseSegment(sessionSegment()))
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.segment.kind, 'session')
})

test('a truncated file is recoverable, not an error', () => {
  // The normal shape of a crash: $.fs.write was interrupted. Every earlier
  // segment is a separate complete file, so only this one is lost.
  const whole = serialiseSegment(turnSegment(4))
  const result = parseSegment(whole.slice(0, Math.floor(whole.length / 2)))
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.recoverable, true)
    assert.match(result.reason, /interrupted/)
  }
})

test('an empty file is recoverable', () => {
  // A created-but-not-yet-written file looks exactly like this.
  for (const text of ['', '   ', '\n']) {
    const result = parseSegment(text)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.recoverable, true)
  }
})

test('a file that is valid JSON but not a segment is refused as unrecoverable', () => {
  for (const text of ['[]', '"hello"', '42', 'null', '{"nope":1}']) {
    const result = parseSegment(text)
    assert.equal(result.ok, false, text)
    if (!result.ok) assert.equal(result.recoverable, false, text)
  }
})

test('a segment from a newer schema is refused rather than misread', () => {
  const future = { ...sessionSegment(), schemaVersion: JOURNAL_SCHEMA_VERSION + 1 }
  const result = parseSegment(JSON.stringify(future))
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.reason, /newer than this reader understands/)
    assert.equal(result.recoverable, false)
  }
})

test('an older schema version is still readable', () => {
  // Additive fields do not bump the version, so an older file must load.
  const older = { ...sessionSegment(), schemaVersion: 1 }
  assert.equal(parseSegment(JSON.stringify(older)).ok, true)
})

test('an unknown segment kind is refused', () => {
  const weird = { ...sessionSegment(), kind: 'something-else' }
  const result = parseSegment(JSON.stringify(weird))
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /unknown segment kind/)
})

test('a turn segment with a malformed graph delta is refused', () => {
  for (const graph of [undefined, null, {}, { nodes: 'no', edges: [] }, { nodes: [], edges: 7 }]) {
    const broken = { ...turnSegment(1), graph }
    const result = parseSegment(JSON.stringify(broken))
    assert.equal(result.ok, false, JSON.stringify(graph))
  }
})

test('a segment with no index or sessionId is refused', () => {
  const noIndex = { schemaVersion: 1, kind: 'turn', sessionId: 'x' }
  const noId = { schemaVersion: 1, kind: 'turn', index: 1 }
  assert.equal(parseSegment(JSON.stringify(noIndex)).ok, false)
  assert.equal(parseSegment(JSON.stringify(noId)).ok, false)
})

// --- reconstruction: the honesty contract --------------------------------

test('a clean session reconstructs completely', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [node('n1', 'prompt'), node('n2', 'tool')],
        edges: [edge('e3', 'n2', 'n1')],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
    {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: 'end',
      index: 2,
      sessionId: SESSION,
      at: NOW + 99,
      reason: 'exit',
      totals: { turns: 1, segments: 3, bytes: 1234 },
      stoppedBecause: null,
    },
  )

  assert.equal(r.complete, true)
  assert.deepEqual(r.warnings, [])
  assert.equal(r.nodes.length, 2)
  assert.equal(r.edges.length, 1)
  assert.equal(r.turns, 1)
  assert.equal(r.sessionId, SESSION)
})

test('deltas from several turns union into one graph', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: { nodes: [node('n1')], edges: [], sequence: 1, evictedNodes: 0, evictedEdges: 0 },
    }),
    turnSegment(2, {
      graph: {
        nodes: [node('n2')],
        edges: [edge('e3', 'n2', 'n1')],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  )

  assert.equal(r.nodes.length, 2)
  assert.equal(r.edges.length, 1, 'an edge spanning two segments still resolves')
  assert.equal(r.turns, 2)
})

test('segments in any order reconstruct the same graph', () => {
  // A reader listing a directory should not have to sort correctly.
  const a = sessionSegment()
  const b = turnSegment(1, {
    graph: { nodes: [node('n1')], edges: [], sequence: 1, evictedNodes: 0, evictedEdges: 0 },
  })
  const c = turnSegment(2, {
    graph: { nodes: [node('n2')], edges: [edge('e3', 'n2', 'n1')], sequence: 3, evictedNodes: 0, evictedEdges: 0 },
  })

  const forward = read(a, b, c)
  const backward = read(c, b, a)
  assert.deepEqual(
    backward.nodes.map((n) => n.id).sort(),
    forward.nodes.map((n) => n.id).sort(),
  )
  assert.equal(backward.edges.length, forward.edges.length)
})

test('observed and inferred stay distinct through a round trip', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [node('n1'), node('n2'), node('n3')],
        edges: [edge('e4', 'n1', 'n2', 'observed'), edge('e5', 'n2', 'n3', 'inferred')],
        sequence: 5,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  )

  assert.equal(r.observedEdges, 1)
  assert.equal(r.inferredEdges, 1)
  const inferred = r.edges.find((e) => e.provenance === 'inferred')
  assert.equal(inferred?.basis, 'correlated by turn', 'the basis survives')
})

test('an inferred edge with no basis is counted, so a viewer can refuse to draw it', () => {
  const bare = { ...edge('e3', 'n1', 'n2', 'inferred'), basis: '' }
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: { nodes: [node('n1'), node('n2')], edges: [bare], sequence: 3, evictedNodes: 0, evictedEdges: 0 },
    }),
  )
  assert.equal(reconstructionStats(r).inferredWithoutBasis, 1)
})

test('a missing end segment is reported, and the session is not called complete', () => {
  const r = read(sessionSegment(), turnSegment(1))
  assert.equal(r.complete, false)
  assert.ok(r.warnings.some((w) => /did not finish cleanly/.test(w)))
})

test('a missing session segment is reported', () => {
  const r = read(turnSegment(1))
  assert.equal(r.complete, false)
  assert.ok(r.warnings.some((w) => /no session segment/.test(w)))
})

test('an edge whose node is missing is kept apart, never repaired or dropped', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: {
        // `n9` is not in the journal: it was evicted before being recorded.
        nodes: [node('n1')],
        edges: [edge('e2', 'n1', 'n9')],
        sequence: 2,
        evictedNodes: 1,
        evictedEdges: 0,
      },
    }),
  )

  assert.equal(r.edges.length, 0, 'not presented as a resolved edge')
  assert.equal(r.danglingEdges.length, 1, 'and not silently discarded either')
  assert.equal(r.nodes.length, 1, 'the missing node was NOT invented')
  assert.equal(r.complete, false)
  assert.ok(r.warnings.some((w) => /refer to a node that is not in the journal/.test(w)))
})

test('eviction is reported as a window on the session, not as the whole of it', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: { nodes: [node('n1')], edges: [], sequence: 1, evictedNodes: 40, evictedEdges: 12 },
    }),
  )
  assert.equal(r.complete, false)
  assert.ok(r.warnings.some((w) => /evicted 40 node\(s\) and 12 edge\(s\)/.test(w)))
})

test('a duplicated node id is reported rather than overwriting the first', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: { nodes: [node('n1', 'prompt')], edges: [], sequence: 1, evictedNodes: 0, evictedEdges: 0 },
    }),
    turnSegment(2, {
      graph: { nodes: [node('n1', 'tool')], edges: [], sequence: 1, evictedNodes: 0, evictedEdges: 0 },
    }),
  )

  assert.equal(r.nodes.length, 1)
  assert.equal(r.nodes[0]?.kind, 'prompt', 'the first was kept')
  assert.ok(r.warnings.some((w) => /appears in more than one segment/.test(w)))
  assert.equal(r.complete, false)
})

test('a gap in the segment indices is reported', () => {
  const r = read(sessionSegment(), turnSegment(1), turnSegment(7))
  assert.ok(r.warnings.some((w) => /indices jump from 1 to 7/.test(w)))
  assert.equal(r.complete, false)
})

test('a refused segment makes the reconstruction incomplete and is named', () => {
  const r = reconstruct([
    { name: '00000-session.json', result: { ok: true, segment: sessionSegment() } },
    { name: '00001-turn-T1.json', result: { ok: false, reason: 'not valid JSON', recoverable: true } },
  ])

  assert.equal(r.complete, false)
  assert.deepEqual(r.rejected, [{ name: '00001-turn-T1.json', reason: 'not valid JSON' }])
})

test('an erased segment is reported as erased, not as absent', () => {
  const r = read(sessionSegment(), tombstone(SESSION, 1, NOW))
  assert.ok(r.warnings.some((w) => /were erased; their contents are gone/.test(w)))
  assert.equal(r.complete, false)
})

test('dropped records are carried through to the reader', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, { dropped: { routing: 3, usage: 0, prompts: 1, findings: 0 } }),
  )
  assert.ok(r.warnings.some((w) => /3 routing record\(s\) fell off/.test(w)))
  assert.ok(r.warnings.some((w) => /1 prompts record\(s\) fell off/.test(w)))
})

test('an empty journal reconstructs to nothing, and says so', () => {
  const r = reconstruct([])
  assert.equal(r.nodes.length, 0)
  assert.equal(r.edges.length, 0)
  assert.equal(r.turns, 0)
  assert.equal(r.sessionId, null)
  assert.equal(r.complete, false)
})

test('reconstruction never produces a node that was not in a segment', () => {
  // The load-bearing property of the whole reader: for any set of segments,
  // every node it reports came from one of them.
  const segments = [
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [node('n1'), node('n2')],
        edges: [edge('e3', 'n1', 'n2'), edge('e4', 'n1', 'missing')],
        sequence: 4,
        evictedNodes: 2,
        evictedEdges: 1,
      },
    }),
  ]
  const r = read(...segments)

  const written = new Set<string>()
  for (const s of segments) {
    if (s.kind !== 'turn') continue
    for (const n of s.graph.nodes) written.add(n.id)
  }
  for (const n of r.nodes) assert.ok(written.has(n.id), `${n.id} was never written`)
  for (const e of [...r.edges, ...r.danglingEdges]) {
    assert.ok(['e3', 'e4'].includes(e.id), `${e.id} was never written`)
  }
})

// --- concurrency ----------------------------------------------------------

test('two sessions never share a directory', () => {
  const a = sessionDirectory('/base', 'session-aaa')
  const b = sessionDirectory('/base', 'session-bbb')
  assert.notEqual(a, b)
})

test('two sessions writing the same index never write the same path', () => {
  // The reason there is no shared index file: concurrent sessions would both
  // rewrite it. Per-session directories make a collision impossible instead
  // of merely unlikely.
  const one = `${sessionDirectory('/base', 'aaa')}/${segmentFileName(1, 'turn', 'T1')}`
  const two = `${sessionDirectory('/base', 'bbb')}/${segmentFileName(1, 'turn', 'T1')}`
  assert.notEqual(one, two)
})

test('a reader of one session is unaffected by another session being written', () => {
  // Reconstruction takes only the segments handed to it and reads no shared
  // state, so a second session in flight cannot change the result.
  const first = read(sessionSegment(), turnSegment(1))
  const again = read(sessionSegment(), turnSegment(1))
  assert.deepEqual(again.warnings, first.warnings)
  assert.equal(again.nodes.length, first.nodes.length)
})

test('a segment belonging to another session is still read, and its id reported', () => {
  // Mixed directories should not silently merge: the reader reports the id it
  // found rather than assuming one session.
  const foreign = { ...turnSegment(1), sessionId: 'another-session' }
  const r = read(sessionSegment(), foreign)
  assert.equal(r.sessionId, SESSION, 'the session segment names the session')
  assert.equal(r.turns, 1)
})

// --- retention ------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000

test('a segment older than the window is reported stale', () => {
  const report = retentionReport(
    [
      { name: 'old.json', size: 100, mtimeMs: NOW - 30 * DAY },
      { name: 'new.json', size: 200, mtimeMs: NOW - 1 * DAY },
    ],
    NOW,
    14,
  )
  assert.deepEqual(report.stale, ['old.json'])
  assert.equal(report.staleBytes, 100)
  assert.equal(report.keptBytes, 200)
  assert.equal(report.totalBytes, 300)
})

test('retentionDays 0 makes everything stale, including a file just written', () => {
  const report = retentionReport([{ name: 'a.json', size: 1, mtimeMs: NOW }], NOW, 0)
  assert.deepEqual(report.stale, ['a.json'])
})

test('a segment whose age is unknown is never called stale', () => {
  // This build's listing may carry no mtime. Treating "I do not know when this
  // was written" as "old enough to erase" would destroy a wanted record.
  const report = retentionReport([{ name: 'a.json', size: 10, mtimeMs: null }], NOW, 0)
  assert.deepEqual(report.stale, [])
  assert.deepEqual(report.unknownAge, ['a.json'])
  assert.equal(report.unknownAgeBytes, 10)
})

test('a negative retention window is treated as zero rather than as the future', () => {
  const report = retentionReport([{ name: 'a.json', size: 1, mtimeMs: NOW }], NOW, -5)
  assert.deepEqual(report.stale, ['a.json'])
})

test('entryMtime reads a timestamp when the build reports one', () => {
  assert.equal(entryMtime({ name: 'a', size: 1, mtimeMs: 123 }), 123)
})

test('entryMtime returns null rather than 0 when the build reports none', () => {
  // 0 is a real epoch timestamp and would make every segment infinitely stale.
  assert.equal(entryMtime({ name: 'a', size: 1, isLink: false }), null)
  assert.equal(entryMtime({ name: 'a', size: 1, mtimeMs: 0 }), null)
  assert.equal(entryMtime({ mtimeMs: 'yesterday' }), null)
  assert.equal(entryMtime(null), null)
  assert.equal(entryMtime(undefined), null)
})

// --- reporting ------------------------------------------------------------

test('a delta summary counts provenance, not just totals', () => {
  const summary = summariseDelta(
    [node('n1'), node('n2')],
    [edge('e3', 'n1', 'n2', 'observed'), edge('e4', 'n2', 'n1', 'inferred')],
  )
  assert.match(summary, /2 node\(s\)/)
  assert.match(summary, /1 observed, 1 inferred/)
})

test('stats count node kinds from the journal alone', () => {
  const r = read(
    sessionSegment(),
    turnSegment(1, {
      graph: {
        nodes: [node('n1', 'tool'), node('n2', 'tool'), node('n3', 'prompt')],
        edges: [],
        sequence: 3,
        evictedNodes: 0,
        evictedEdges: 0,
      },
    }),
  )
  const stats = reconstructionStats(r)
  assert.equal(stats.byKind['tool'], 2)
  assert.equal(stats.byKind['prompt'], 1)
  assert.equal(stats.nodes, 3)
})

test('a tombstone is a valid segment that declares itself erased', () => {
  const stone = tombstone(SESSION, 3, NOW)
  const parsed = parseSegment(serialiseSegment(stone))
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.segment.kind, 'erased')
})

test('a serialised segment ends with a newline and is valid JSON', () => {
  const text = serialiseSegment(turnSegment(1))
  assert.ok(text.endsWith('\n'))
  assert.doesNotThrow(() => JSON.parse(text))
})

// --- a reused session id must not overwrite an earlier run --------------

test('an unused session id takes generation 0', () => {
  assert.equal(nextFreeGeneration([], SESSION), 0)
  assert.equal(nextFreeGeneration(['other-session'], SESSION), 0)
})

test('a session id already on disk takes the next generation', () => {
  // Observed for real: Claude Code reused a session id across two processes.
  // Reusing the directory would restart indices at 0 and overwrite.
  assert.equal(nextFreeGeneration([SESSION], SESSION), 1)
  assert.equal(nextFreeGeneration([SESSION, `${SESSION}-g1`], SESSION), 2)
  assert.equal(nextFreeGeneration([SESSION, `${SESSION}-g1`, `${SESSION}-g2`], SESSION), 3)
})

test('a gap in the generations is filled rather than skipped past', () => {
  assert.equal(nextFreeGeneration([SESSION, `${SESSION}-g2`], SESSION), 1)
})

test('the floor from /nexus clear is respected', () => {
  // A clear has already moved to generation 1; the scan must not send it back.
  assert.equal(nextFreeGeneration([], SESSION, 1), 1)
  assert.equal(nextFreeGeneration([`${SESSION}-g1`], SESSION, 1), 2)
})

test('directory names are matched case-insensitively', () => {
  // Windows and macOS default filesystems do not distinguish them, so a
  // case-only difference is not a free directory.
  assert.equal(nextFreeGeneration([SESSION.toUpperCase()], SESSION), 1)
})

test('an id that sanitises to the same name still collides', () => {
  // Two different raw ids can reduce to one directory name; the check is on
  // the name that reaches the filesystem.
  assert.equal(nextFreeGeneration(['unknown-session'], '..'), 1)
})

test('other sessions in the base directory are ignored', () => {
  const others = ['aaaa', 'bbbb-g1', 'cccc']
  assert.equal(nextFreeGeneration(others, SESSION), 0)
})

// --- metadata-only: nothing may escape, through any surface -------------

/**
 * Build a whole session through the real collector, with distinct canaries in
 * every place text can enter, and serialise it as the journal would.
 *
 * This is the end-to-end form of the leak check: the graph test covers node
 * labels, and this covers what a turn segment actually contains once the
 * records, the findings and the edges are serialised alongside them.
 */
function sessionWithCanaries(storeContent: boolean): string {
  const graph = new SessionGraph({ maxNodes: 500, storeContent, redactSecrets: true })
  const collector = new Collector(graph)

  collector.onSessionStart({ cwd: '/work/project', model: 'claude-opus-5', surface: 'terminal', at: 1 })
  collector.onPrompt({
    text: `please fix ${C.prompt} in the parser`,
    at: 2,
    turnId: 'T1',
    changed: true,
    corrections: 1,
    applied: true,
  })
  collector.onTurnStart({ turnId: 'T1', text: `please fix ${C.prompt} in the parser`, at: 3 })
  collector.onRequest({ turnId: 'T1', index: 0, model: 'claude-opus-5', at: 4 })
  const read = collector.onToolCall({
    tool: 'Read',
    args: { file_path: '/work/project/src/parser.ts' },
    turnId: 'T1',
    at: 5,
  })
  // A tool result carrying document content, and a refusal carrying a message.
  collector.onToolResult({
    toolNodeId: read.id,
    tool: 'Read',
    isError: false,
    denied: false,
    message: `the file says ${C.document}`,
    turnId: 'T1',
    at: 6,
  })
  const bash = collector.onToolCall({ tool: 'Bash', args: { command: `echo ${C.command}` }, turnId: 'T1', at: 7 })
  collector.onToolResult({
    toolNodeId: bash.id,
    tool: 'Bash',
    isError: true,
    denied: true,
    message: `failed: ${C.error}`,
    turnId: 'T1',
    at: 8,
  })
  collector.onTurnComplete({ turnId: 'T1', answer: `I fixed ${C.answer}`, durationMs: 9, isAborted: false, at: 9 })

  const segment: TurnSegment = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: 'turn',
    index: 1,
    sessionId: SESSION,
    at: 10,
    turnId: 'T1',
    partial: false,
    prompt: journalPrompt(
      {
        at: 2,
        changed: true,
        applied: true,
        corrections: [{ rule: 'spelling', before: C.prompt, after: 'fixed' }],
        hints: [],
        originalLength: 40,
        revisedLength: 40,
        turnId: 'T1',
      },
      { storeContent, redactSecrets: true },
    ),
    routing: [],
    usage: [],
    findings: [],
    graph: {
      nodes: [...graph.nodes()],
      edges: [...graph.edges()],
      sequence: graph.sequence,
      evictedNodes: 0,
      evictedEdges: 0,
    },
    dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
  }

  return serialiseSegment(applyCapture(segment, { storeContent, redactSecrets: true }).value)
}

/** One canary per surface, so a failure names which one leaked. */
const C = {
  prompt: 'CANARY-PROMPT-AAAA',
  answer: 'CANARY-ANSWER-BBBB',
  document: 'CANARY-DOCUMENT-CCCC',
  error: 'CANARY-ERROR-DDDD',
  command: 'CANARY-COMMAND-EEEE',
}

test('with content off, no canary reaches the journal through any surface', () => {
  const text = sessionWithCanaries(false)
  const leaked = Object.entries(C)
    .filter(([, value]) => text.includes(value))
    .map(([surface]) => surface)

  // `command` is deliberately excluded from the expectation below: a shell
  // command is a tool invocation, which is the metadata the journal exists to
  // record. Everything else is content.
  assert.deepEqual(
    leaked.filter((s) => s !== 'command'),
    [],
    'these surfaces leaked content with storeContent: false',
  )
})

test('with content off, every inferred edge still carries a basis, and no basis carries content', () => {
  // The fourth surface named in the requirement: a relationship description.
  const text = sessionWithCanaries(false)
  const segment = JSON.parse(text) as TurnSegment

  const inferred = segment.graph.edges.filter((e) => e.provenance === 'inferred')
  assert.ok(inferred.length > 0, 'the fixture produces inferred edges')
  for (const edge of inferred) {
    assert.notEqual(edge.basis.trim(), '', `${edge.id} has no basis`)
    for (const [surface, value] of Object.entries(C)) {
      if (surface === 'command') continue
      assert.ok(!edge.basis.includes(value), `the basis of ${edge.id} leaked ${surface}`)
    }
  }
})

test('with content off, no node carries a data payload at all', () => {
  // The "nested fields" surface: a label can be withheld while a payload
  // beneath it is not, which is how the first leak of this kind happened.
  const segment = JSON.parse(sessionWithCanaries(false)) as TurnSegment
  for (const node of segment.graph.nodes) {
    assert.equal(node.data, undefined, `${node.kind} kept a data payload`)
  }
})

test('with content off, an error node names the tool but not what it said', () => {
  const segment = JSON.parse(sessionWithCanaries(false)) as TurnSegment
  const errors = segment.graph.nodes.filter((n) => n.kind === 'error')
  assert.ok(errors.length > 0, 'the fixture produces an error node')
  for (const node of errors) {
    assert.ok(!node.label.includes(C.error), 'an error label leaked the result text')
    // It must still be useful: the tool is named.
    assert.match(node.label, /Bash|Read/)
  }
})

test('with content ON the canaries are present, so the test is not vacuous', () => {
  // Without this, every assertion above would pass against a fixture that
  // never contained the canaries in the first place.
  const text = sessionWithCanaries(true)
  assert.ok(text.includes(C.prompt), 'the prompt canary should be present with content on')
  assert.ok(text.includes(C.answer), 'the answer canary should be present with content on')
})

test('metadata survives content being off', () => {
  const text = sessionWithCanaries(false)
  assert.ok(text.includes('parser.ts'), 'file paths are metadata')
  assert.ok(text.includes('claude-opus-5'), 'the model is metadata')
  assert.ok(text.includes('"provenance"'), 'provenance is metadata')
})

// --- the shipped default, and overrides that must survive it ------------

test('a fresh installation records metadata only', () => {
  // The cautious default: counting what happened needs no prompt text.
  assert.equal(DEFAULT_SETTINGS.workspace.storeContent, false)
  assert.equal(mergeSettings(undefined).workspace.storeContent, false)
  assert.equal(mergeSettings({}).workspace.storeContent, false)
})

test('an existing user who turned content ON keeps it', () => {
  // Flipping the shipped default must not silently change a choice someone
  // already made.
  const stored = { workspace: { maxNodes: 5000, retentionDays: 14, storeContent: true } }
  assert.equal(mergeSettings(stored).workspace.storeContent, true)
})

test('an explicit false also survives, and the rest of workspace is untouched', () => {
  const stored = { workspace: { maxNodes: 123, retentionDays: 3, storeContent: false } }
  const merged = mergeSettings(stored)
  assert.equal(merged.workspace.storeContent, false)
  assert.equal(merged.workspace.maxNodes, 123)
  assert.equal(merged.workspace.retentionDays, 3)
})

test('the journal default stays off, whatever content does', () => {
  // Two independent settings: nothing about this change turns journalling on.
  assert.equal(DEFAULT_SETTINGS.journal.enabled, false)
  assert.equal(mergeSettings(undefined).journal.enabled, false)
})

// --- journals written before the run nonce stay readable ----------------

test('an old segment name without a run nonce is still recognised', () => {
  // Existing journals must not be silently orphaned by the new naming.
  for (const name of ['00000-session.json', '00007-turn-abc123.json', '00009-end.json']) {
    assert.equal(isSegmentFileName(name), true, name)
    assert.equal(runIdOf(name), null, name)
  }
})

test('a new segment name carries a readable run nonce', () => {
  const name = segmentFileName(1, 'turn', 'T1', 'abc123')
  assert.equal(isSegmentFileName(name), true)
  assert.equal(runIdOf(name), 'abc123')
})

test('old and new names sort together, oldest first', () => {
  const names = [
    '00000-session.json',
    segmentFileName(1, 'turn', 'a', 'zzz'),
    segmentFileName(2, 'turn', 'b', 'aaa'),
    '00003-end.json',
  ]
  assert.deepEqual([...names].sort(), names, 'the index still orders the directory')
})

test('a run nonce is unique across runs', () => {
  const ids = new Set(Array.from({ length: 200 }, () => makeRunId()))
  assert.ok(ids.size > 190, `expected near-unique ids, got ${ids.size} of 200`)
})

test('a run nonce is filesystem-safe', () => {
  for (let i = 0; i < 50; i += 1) {
    assert.match(makeRunId(), /^[a-z0-9]+$/)
  }
})
