/**
 * Typecheck the mod against the declarations Claude Code generated for THIS
 * build, when they exist.
 *
 * Those files are the authoritative API surface: Claude Code writes them into
 * `.claude-plugin/types/` each time it loads the mod from a `--plugin-dir`
 * session, and they carry the version that wrote them. The generated declarations are never distributed with NEXUS.
 * Generate them locally before running the full typecheck.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const generated = join(repoRoot, 'plugins', 'nexus', '.claude-plugin', 'types', 'claude-code', 'index.d.ts')

if (!existsSync(generated)) {
  console.log('typecheck-api: no generated declarations yet.')
  console.log('  Claude Code writes them when it loads the mod:')
  console.log('    claude --plugin-dir ./plugins/nexus')
  console.log('  Generate local definitions before running the mod typecheck.')
  process.exit(0)
}

const first = readFileSync(generated, 'utf8').split('\n')[0] ?? ''
console.log(`typecheck-api: ${first.replace(/^\/\/\s*/, '')}`)

try {
  execFileSync('npx', ['tsc', '-p', join(repoRoot, 'tsconfig.generated.json'), '--noEmit'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
} catch {
  console.error('\n✘ The mod does not typecheck against this build\'s own declarations.')
  console.error('  That means NEXUS is using the API in a way this version does not describe.')
  process.exit(1)
}

console.log('✔ Mod source typechecks against the declarations this build generated.')
