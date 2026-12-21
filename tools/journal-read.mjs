/**
 * Read a NEXUS journal and rebuild the session from it.
 *
 * This is the "separate reader" half of the Phase 1 contract: it runs outside
 * Claude Code, has no access to the mod's memory, and reconstructs the session
 * from the files alone. If the journal is wrong or incomplete, this tool has to
 * say so rather than produce something plausible.
 *
 * It imports the mod's own `journal.ts` on purpose. A reader with its own copy
 * of the schema is a reader that drifts from the writer; sharing the module
 * means `parseSegment` and `reconstruct` are the same code the tests exercise.
 *
 * Usage:
 *   node --experimental-strip-types tools/journal-read.mjs <dir> [--json]
 *
 * `<dir>` is either one session directory or a base directory holding several.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  isSegmentFileName,
  parseSegment,
  reconstruct,
  reconstructionStats,
  formatBytes,
} from '../plugins/nexus/src/modules/journal.ts'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const target = args.find((a) => !a.startsWith('--'))

if (target === undefined) {
  console.error('usage: node --experimental-strip-types tools/journal-read.mjs <dir> [--json]')
  process.exit(2)
}

/** Session directories under `dir`, or `dir` itself when it holds segments. */
function findSessionDirs(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    console.error(`cannot read ${dir}: ${error.message}`)
    process.exit(2)
  }
  if (entries.some((e) => e.isFile() && isSegmentFileName(e.name))) return [dir]
  return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name))
}

/** Read and parse every segment in one session directory. */
function readSession(dir) {
  const names = readdirSync(dir)
    .filter((n) => isSegmentFileName(n))
    .sort()

  let bytes = 0
  const parsed = names.map((name) => {
    const path = join(dir, name)
    bytes += statSync(path).size
    let text = ''
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      return { name, result: { ok: false, reason: `unreadable: ${error.message}`, recoverable: false } }
    }
    return { name, result: parseSegment(text) }
  })

  return { dir, bytes, segmentFiles: names.length, parsed }
}

const results = findSessionDirs(target).map((dir) => {
  const read = readSession(dir)
  const r = reconstruct(read.parsed)
  return { ...read, reconstruction: r, stats: reconstructionStats(r) }
})

if (asJson) {
  // Everything, including the warnings: a machine reader must not get a
  // cleaner picture than a human one.
  console.log(
    JSON.stringify(
      results.map((r) => ({
        directory: r.dir,
        bytes: r.bytes,
        segmentFiles: r.segmentFiles,
        sessionId: r.reconstruction.sessionId,
        complete: r.reconstruction.complete,
        turns: r.reconstruction.turns,
        stats: r.stats,
        nodes: r.reconstruction.nodes,
        edges: r.reconstruction.edges,
        danglingEdges: r.reconstruction.danglingEdges,
        warnings: r.reconstruction.warnings,
        rejected: r.reconstruction.rejected,
        session: r.reconstruction.session,
        end: r.reconstruction.end,
      })),
      null,
      2,
    ),
  )
  process.exit(0)
}

if (results.length === 0) {
  console.log(`No journal segments found under ${target}.`)
  process.exit(0)
}

for (const r of results) {
  const { reconstruction: rec, stats } = r
  console.log('='.repeat(72))
  console.log(`session   ${rec.sessionId ?? '(unknown)'}`)
  console.log(`directory ${r.dir}`)
  console.log(`segments  ${r.segmentFiles} file(s), ${formatBytes(r.bytes)}`)

  if (rec.session !== null) {
    const s = rec.session
    console.log(`model     ${s.sessionModel || '(not recorded)'}`)
    console.log(`root      ${s.projectRoot || '(not recorded)'}`)
    console.log(`surface   ${s.surface ?? '(none)'}`)
    console.log(
      `capture   content ${s.capture.storeContent ? 'on' : 'off'}, redaction ${s.capture.redactSecrets ? 'on' : 'OFF'}, maxNodes ${s.capture.maxNodes}`,
    )
    const on = Object.entries(s.modules)
      .filter(([, v]) => v)
      .map(([k]) => k)
    console.log(`modules   ${on.join(', ') || '(none)'}`)
  }
  console.log(`ended     ${rec.end === null ? 'NO end segment' : rec.end.reason}`)
  console.log('')

  console.log(`turns     ${rec.turns}`)
  console.log(`nodes     ${stats.nodes}`)
  console.log(`edges     ${stats.edges}  (${stats.observedEdges} observed, ${stats.inferredEdges} inferred)`)
  if (rec.danglingEdges.length > 0) {
    console.log(`dangling  ${rec.danglingEdges.length} edge(s) whose endpoints are not in the journal`)
  }
  if (stats.inferredWithoutBasis > 0) {
    console.log(`! ${stats.inferredWithoutBasis} inferred edge(s) carry no basis and should not be drawn as facts`)
  }

  const kinds = Object.entries(stats.byKind).sort((a, b) => b[1] - a[1])
  if (kinds.length > 0) {
    console.log('')
    console.log('nodes by kind')
    for (const [kind, n] of kinds) console.log(`  ${kind.padEnd(10)} ${n}`)
  }

  const inferred = rec.edges.filter((e) => e.provenance === 'inferred')
  if (inferred.length > 0) {
    console.log('')
    console.log('inferred relationships, and why the session believed them')
    for (const edge of inferred.slice(0, 10)) {
      const from = rec.nodes.find((n) => n.id === edge.from)
      const to = rec.nodes.find((n) => n.id === edge.to)
      console.log(`  ${from?.kind ?? edge.from} --${edge.kind}--> ${to?.kind ?? edge.to}`)
      console.log(`    basis: ${edge.basis || '(none recorded)'}`)
    }
    if (inferred.length > 10) console.log(`  … and ${inferred.length - 10} more`)
  }

  console.log('')
  console.log(`complete  ${rec.complete ? 'yes — nothing is known to be missing' : 'NO'}`)
  if (rec.warnings.length > 0) {
    console.log('')
    console.log('what is missing or uncertain')
    for (const w of rec.warnings) console.log(`  - ${w}`)
  }
  if (rec.rejected.length > 0) {
    console.log('')
    console.log('segments this reader refused')
    for (const bad of rec.rejected) console.log(`  - ${bad.name}: ${bad.reason}`)
  }
  console.log('')
}
