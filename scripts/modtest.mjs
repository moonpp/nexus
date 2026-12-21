/**
 * Run the official mods test kit (`claude plugin test`) if this build has it.
 *
 * On a build without it the script says so and exits 0, because the absence of
 * a command is an environment fact, not a NEXUS defect. `npm test` is the
 * suite that gates correctness here.
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { findClaude, MODS_MINIMUM_DESKTOP } from './find-claude.mjs'

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'nexus')

const found = findClaude()
if (!found) {
  console.log('claude plugin test: no `claude` executable found; skipping.')
  process.exit(0)
}

const version = found.version

// Detect the subcommand rather than inferring it from the version number.
let hasTest = false
try {
  const help = execFileSync(found.exe, ['plugin', '--help'], { encoding: 'utf8', timeout: 120_000 })
  hasTest = /^\s*test\b/m.test(help)
} catch {
  hasTest = false
}

if (!hasTest) {
  console.log(`claude plugin test: not available on Claude Code ${version ?? 'unknown'}.`)
  console.log(`  The mods test kit needs ${MODS_MINIMUM_DESKTOP}+ (Desktop app). See ENVIRONMENT.md §3.`)
  console.log('  plugins/nexus/tests/nexus.test.ts is written and waiting for it.')
  console.log('  The executable suite on this build is: npm test')
  process.exit(0)
}

console.log(`claude plugin test (Claude Code ${version}) in ${pluginDir}\n`)
try {
  const out = execFileSync(found.exe, ['plugin', 'test', pluginDir], {
    encoding: 'utf8',
    timeout: 600_000,
  })
  console.log(out)
} catch (error) {
  console.log(`${error.stdout ?? ''}${error.stderr ?? ''}`)
  console.error('\n✘ claude plugin test failed.')
  process.exit(1)
}
