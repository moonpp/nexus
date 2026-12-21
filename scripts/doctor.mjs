/**
 * NEXUS environment readiness check.
 *
 * Reports whether this machine can load, run and test a mod, and for each
 * definition-of-done item that needs a live session, says whether it is now
 * verifiable. Run it after updating Claude Code to confirm the update took.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  atLeast,
  findAllClaude,
  findClaude,
  MODS_MINIMUM_DESKTOP,
  MODS_MINIMUM_TERMINAL,
} from './find-claude.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = join(repoRoot, 'plugins', 'nexus')

const tick = (ok) => (ok ? '✔' : '✘')

console.log('NEXUS environment check')
console.log('='.repeat(60))

// --- Node ----------------------------------------------------------------
const nodeMajor = Number(process.versions.node.split('.')[0])
const nodeOk = nodeMajor >= 22
console.log(`\n${tick(nodeOk)} Node.js ${process.versions.node}${nodeOk ? '' : '  (need >= 22 for the test suite)'}`)

// --- Claude Code ---------------------------------------------------------
const found = findClaude()
if (!found) {
  console.log('\n✘ No `claude` executable found.')
  console.log('    Looked at: CLAUDE_CODE_EXECPATH, PATH, Claude Desktop app package.')
  console.log('\n  Install the CLI (Windows PowerShell):')
  console.log('    irm https://claude.ai/install.ps1 | iex')
  process.exit(1)
}

const version = found.version
const all = findAllClaude()
const onPath = all.some((c) => c.source === 'PATH' && c.version === version)

if (all.length > 1) {
  console.log('\n  installed copies, newest first:')
  for (const c of all) console.log(`    ${c.version ?? '(not runnable)'}  ${c.source}`)
}
const canLoadMods = atLeast(version, MODS_MINIMUM_DESKTOP)
const canLoadModsTerminal = atLeast(version, MODS_MINIMUM_TERMINAL)

console.log(`\n  claude: ${found.exe}`)
console.log(`    found via: ${found.source}`)
console.log(`${tick(true)} version ${version ?? 'unknown'}`)
console.log(`${tick(onPath)} on PATH${onPath ? '' : '  (only reachable by full path; the Desktop app bundles it)'}`)
console.log(`${tick(canLoadMods)} >= ${MODS_MINIMUM_DESKTOP} — mods load in the Desktop app Code tab`)
console.log(`${tick(canLoadModsTerminal)} >= ${MODS_MINIMUM_TERMINAL} — mods load in a terminal session`)

// --- Tooling -------------------------------------------------------------
let help = ''
try {
  help = execFileSync(found.exe, ['plugin', '--help'], { encoding: 'utf8', timeout: 120_000 })
} catch {
  help = ''
}
const hasValidate = /^\s*validate\b/m.test(help)
const hasTest = /^\s*test\b/m.test(help)

console.log(`\n${tick(hasValidate)} claude plugin validate  (static analysis of the hooks module)`)
console.log(`${tick(hasTest)} claude plugin test      (the claude-code/testing kit)`)

// --- Repo ----------------------------------------------------------------
const hasManifest = existsSync(join(pluginDir, '.claude-plugin', 'plugin.json'))
const hasHooks = existsSync(join(pluginDir, 'hooks', 'hooks.json'))
const hasModule = existsSync(join(pluginDir, 'hooks', 'register.ts'))
const hasGenerated = existsSync(join(pluginDir, '.claude-plugin', 'types'))

console.log(`\n${tick(hasManifest && hasHooks && hasModule)} plugin files present`)
console.log(
  `${tick(hasGenerated)} generated type declarations in .claude-plugin/types/` +
    (hasGenerated
      ? '  — prefer these over types/claude-code.d.ts'
      : '  — written the first time Claude Code loads the mod with --plugin-dir'),
)

// --- What this means -----------------------------------------------------
console.log(`\n${'='.repeat(60)}`)
console.log('Verifiable on this machine right now:\n')

const rows = [
  ['Pure-core logic tests (npm test)', nodeOk],
  ['Strict typecheck (npm run typecheck)', nodeOk],
  ['Static validation + API footprint (npm run validate)', hasValidate],
  ['Integration tests through the engine (npm run modtest)', hasTest],
  ['Mod loads live in a session (claude --plugin-dir)', canLoadModsTerminal || canLoadMods],
  ['Prompt correction on real prompts (DoD 2)', canLoadModsTerminal || canLoadMods],
  ['Model routing at request level (DoD 3)', canLoadModsTerminal || canLoadMods],
  ['Guardian against the live permission system (DoD 6)', canLoadModsTerminal || canLoadMods],
]
for (const [label, ok] of rows) console.log(`  ${tick(ok)} ${label}`)

if (canLoadMods && hasTest) {
  console.log('\n  This environment can verify everything. Next:')
  console.log('    npm run verify')
  console.log(`    claude --plugin-dir ${pluginDir}`)
  console.log('    then in the session:  /nexus status')
} else {
  console.log('\n  To make the rest verifiable, install or update the CLI.')
  console.log('    Windows PowerShell:   irm https://claude.ai/install.ps1 | iex')
  console.log('    or npm:               npm install -g @anthropic-ai/claude-code@latest')
  console.log('    Desktop app Code tab: update the app itself (https://claude.com/download)')
  console.log('\n  Then re-run:  npm run doctor')
}

console.log('')
