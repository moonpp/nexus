/**
 * Write disposable journal fixtures at a few sizes, for benchmarking.
 *
 * These are synthetic — they are for measuring how the viewer behaves at 100,
 * 1000 and 5000 nodes, which no real session here reaches. They are written
 * in the real segment format and read through the real reader, so what is
 * being measured is the real pipeline; only the content is manufactured, and
 * they go in a throwaway directory that is never pointed at a real journal.
 *
 *   node tools/cockpit/tests/make-bench-journal.mjs <dir>
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
if (root === undefined) {
  console.error('usage: make-bench-journal.mjs <dir>')
  process.exit(2)
}

const KINDS = ['tool', 'file', 'request', 'decision', 'output', 'error', 'change', 'test', 'url']
const EDGE_KINDS = ['caused-by', 'reads-from', 'depends-on', 'generated-by']

/** A deterministic generator, so a benchmark is comparable run to run. */
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

rmSync(root, { recursive: true, force: true })

for (const size of [100, 1000, 5000]) {
  const id = `bench-${String(size).padStart(5, '0')}`
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const random = rng(size)
  const now = Date.now()

  writeFileSync(
    join(dir, '00000-session-rbench.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'session',
        index: 0,
        sessionId: id,
        at: now,
        cwd: '/bench',
        projectRoot: '/bench',
        sessionModel: 'claude-opus-5',
        surface: 'terminal',
        modules: { workspace: true, router: true },
        capture: { storeContent: false, redactSecrets: true, perStep: false, maxNodes: 5000 },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  // Spread the nodes over several turns, as a real long session would be.
  const turns = Math.max(1, Math.round(size / 40))
  const perTurn = Math.ceil(size / turns)
  let made = 0
  let seq = 0
  /** Every node id made so far, so an edge can point at a real one. */
  const nodeIds = []

  for (let t = 0; t < turns; t += 1) {
    const nodes = []
    const edges = []
    for (let i = 0; i < perTurn && made < size; i += 1) {
      seq += 1
      made += 1
      // Remember this node's own id: `seq` also advances for edges, so it
      // cannot be used to refer back to a node afterwards.
      const nodeId = `n${seq}`
      nodeIds.push(nodeId)
      const kind = KINDS[Math.floor(random() * KINDS.length)]
      nodes.push({
        id: nodeId,
        kind,
        label: `${kind} ${made} /bench/path/to/some/file-${made}.ts`,
        at: now + made,
        turnId: `turn-${t}`,
      })
      // Join most nodes to an earlier one, so the graph is connected rather
      // than a cloud of unrelated points.
      if (nodeIds.length > 1 && random() < 0.92) {
        seq += 1
        const target = nodeIds[Math.floor(random() * (nodeIds.length - 1))]
        const inferred = random() < 0.35
        edges.push({
          id: `e${seq}`,
          from: nodeId,
          to: target,
          kind: EDGE_KINDS[Math.floor(random() * EDGE_KINDS.length)],
          provenance: inferred ? 'inferred' : 'observed',
          basis: inferred ? 'correlated by position in the turn' : '',
          at: now + made,
        })
      }
    }

    writeFileSync(
      join(dir, `${String(t + 1).padStart(5, '0')}-turn-turn${t}-rbench.json`),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'turn',
          index: t + 1,
          sessionId: id,
          at: now + t,
          turnId: `turn-${t}`,
          partial: false,
          prompt: null,
          routing: [
            {
              turnId: `turn-${t}`,
              stepIndex: 0,
              engineResolved: 'claude-opus-5',
              requested: t % 3 === 0 ? 'claude-haiku-5-5' : null,
              actual: t % 3 === 0 ? 'claude-haiku-5-5' : 'claude-opus-5',
              tier: t % 3 === 0 ? 'light' : 'advanced',
              action: t % 3 === 0 ? 'switch' : 'keep',
              reason: 'benchmark fixture',
              expectation: 'none',
              outcome: t % 3 === 0 ? 'applied' : 'kept',
              at: now + t,
            },
          ],
          usage: [
            {
              turnId: `turn-${t}`,
              stepIndex: 0,
              model: t % 3 === 0 ? 'claude-haiku-5-5' : 'claude-opus-5',
              input_tokens: 10,
              output_tokens: 40,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 5,
              at: now + t,
            },
          ],
          findings: [],
          graph: { nodes, edges, sequence: seq, evictedNodes: 0, evictedEdges: 0 },
          dropped: { routing: 0, usage: 0, prompts: 0, findings: 0 },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  }

  writeFileSync(
    join(dir, `${String(turns + 1).padStart(5, '0')}-end-rbench.json`),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'end',
        index: turns + 1,
        sessionId: id,
        at: now + 9999,
        reason: 'exit',
        totals: { turns, segments: turns + 2, bytes: 0 },
        stoppedBecause: null,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  console.log(`  ${id}: ${made} nodes across ${turns} turn segment(s)`)
}

console.log(`✔ benchmark fixtures in ${root}`)
