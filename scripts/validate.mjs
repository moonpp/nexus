/**
 * Run `claude plugin validate` on the NEXUS plugin and assert its mods API
 * footprint has not grown.
 *
 * The footprint assertion is the point. The validator's `calls:` line is the
 * only mechanical statement of what the mod can reach, so NEXUS pins it: any
 * new mods API call shows up as a failure here and has to be acknowledged
 * deliberately rather than slipping in. That is what makes `/nexus perms`
 * trustworthy.
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { atLeast, claudeVersion, findClaude, MODS_MINIMUM_DESKTOP } from './find-claude.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(repoRoot, 'plugins', 'nexus')

/**
 * The exact mods API calls NEXUS is allowed to make.
 * Adding to this list is a security-relevant change: update `/nexus perms`
 * and docs/VERIFICATION.md in the same commit.
 */
const ALLOWED_CALLS = [
  '$.command.register',
  // Journal only, off by default: lists this session's own segment directory
  // so `/nexus journal` can report and erase what is there. Read-only — the
  // mods fs surface has no remove, which is why `erase` overwrites instead.
  '$.fs.list',
  '$.fs.write',
  // Time Machine only, off by default, read-only git subcommands only. Safe by
  // construction: see plugins/nexus/src/modules/timemachine.ts.
  '$.process.run',
  // Journal only: names the session's directory after Claude Code's own
  // session id, so a journal can be matched to the transcript it came from.
  '$.session.id',
  '$.session.model',
  '$.session.root',
  '$.session.usage',
  '$.store.delete',
  '$.store.get',
  '$.store.set',
  '$.ui.ask',
  '$.ui.close',
  '$.ui.invalidate',
  '$.ui.log',
  '$.ui.open',
  '$.ui.resolve',
]

/** Calls that must never appear, with why. */
const FORBIDDEN_CALLS = {
  '$.http.fetch': 'NEXUS must make no network requests',
  '$.telemetry.log': 'NEXUS must have no analytics',
  '$.telemetry.mark': 'NEXUS must have no analytics',
  '$.prompt.submit': 'NEXUS must never start a turn on its own',
  '$.process.spawn': 'Time Machine uses run only; nothing streams a long-running process',
  '$.mcp.call': 'NEXUS must not call MCP tools',
  '$.env.set': 'NEXUS must not mutate the environment',
}

function fail(message) {
  console.error(`\n✘ ${message}\n`)
  process.exit(1)
}

const found = findClaude()
if (!found) {
  fail(
    'Could not find a `claude` executable.\n' +
      '  Looked at: CLAUDE_CODE_EXECPATH, PATH, and the Claude Desktop app package.\n' +
      '  Install the CLI, or run this from a Claude Code session so CLAUDE_CODE_EXECPATH is set.',
  )
}

const version = claudeVersion(found.exe)
console.log(`claude: ${found.exe}`)
console.log(`  found via: ${found.source}`)
console.log(`  version:   ${version ?? 'unknown'}`)

if (!atLeast(version, MODS_MINIMUM_DESKTOP)) {
  console.log(
    `\n  NOTE: ${version} is below the mods minimum (${MODS_MINIMUM_DESKTOP} in the Desktop app).\n` +
      '  Static validation below still runs and is still meaningful, but the mod\n' +
      '  cannot be loaded at runtime on this build. See ENVIRONMENT.md §3.',
  )
}

console.log(`\nvalidating ${pluginDir}\n`)

let output = ''
let exitCode = 0
try {
  output = execFileSync(found.exe, ['plugin', 'validate', pluginDir, '--strict'], {
    encoding: 'utf8',
    timeout: 300_000,
  })
} catch (error) {
  output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  exitCode = typeof error.status === 'number' ? error.status : 1
}

console.log(output.trim())

if (!output.includes('Validation passed')) {
  fail(`claude plugin validate did not pass (exit ${exitCode}).`)
}

// --- Footprint assertions -------------------------------------------------

const callsLine = output.split(/\r?\n/).find((l) => l.includes('calls:'))
if (!callsLine) {
  fail('Validator output had no `calls:` line, so the API footprint could not be checked.')
}

const reported = callsLine
  .slice(callsLine.indexOf('calls:') + 'calls:'.length)
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0 && s !== 'nothing on $')

const unexpected = reported.filter((c) => !ALLOWED_CALLS.includes(c))
const missing = ALLOWED_CALLS.filter((c) => !reported.includes(c))
const forbidden = reported.filter((c) => Object.hasOwn(FORBIDDEN_CALLS, c))

let problems = false

if (forbidden.length > 0) {
  console.error('\n✘ FORBIDDEN mods API calls present:')
  for (const c of forbidden) console.error(`    ${c} — ${FORBIDDEN_CALLS[c]}`)
  problems = true
}

if (unexpected.length > 0) {
  console.error('\n✘ Undeclared mods API calls (footprint grew):')
  for (const c of unexpected) console.error(`    ${c}`)
  console.error('  If intended, add it to ALLOWED_CALLS in scripts/validate.mjs,')
  console.error('  and update /nexus perms and docs/VERIFICATION.md to match.')
  problems = true
}

if (missing.length > 0) {
  // Not a failure: a call can legitimately disappear. But it means the
  // declared footprint and /nexus perms now overstate what NEXUS reaches.
  console.log('\n  note: declared but no longer called (perms text may overstate):')
  for (const c of missing) console.log(`    ${c}`)
}

if (problems) process.exit(1)

console.log(`\n✔ API footprint matches the ${ALLOWED_CALLS.length} declared calls; none of the forbidden calls present.`)
