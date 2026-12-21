/**
 * Bundle the Neural Workspace.
 *
 * Two entry points — the page and the layout worker — both bundled with no
 * external anything. The output is built locally, so `npm run cockpit` works without network after the bundle is built.
 *
 * `npm run cockpit:check` rebuilds and compares, so local output cannot
 * drift from source without a test noticing.
 */
import { build } from 'esbuild'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'public')
const check = process.argv.includes('--check')

/** Shared options, so the check build is byte-identical to the real one. */
const common = {
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  /*
   * The automatic JSX runtime, set here rather than left to a tsconfig.
   *
   * esbuild reads the nearest `tsconfig.json`, which is the mod's and sets no
   * `jsx` — so it fell back to the classic transform, emitted
   * `React.createElement`, and the page died with "React is not defined".
   * Stating it at the only place that builds the bundle removes the
   * dependency on which config file happens to be nearest.
   */
  jsx: 'automatic',
  /*
   * React's production build.
   *
   * Without this, `process.env.NODE_ENV` is undefined and the development
   * build is bundled: larger, slower, and — the part that actually bit —
   * StrictMode double-invokes effects, which was interfering with the
   * canvas's ResizeObserver lifecycle.
   */
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true,
  // No sourcemap: it would embed the whole source in the local output
  // and triple its size for a viewer nobody debugs in production.
  sourcemap: false,
  legalComments: 'eof',
  logLevel: 'warning',
  // Nothing is fetched at runtime; everything is in the bundle.
  external: [],
}

const targets = [
  { entry: join(HERE, 'ui', 'main.tsx'), out: join(OUT, 'app.bundle.js') },
  { entry: join(HERE, 'ui', 'layout', 'worker.ts'), out: join(OUT, 'worker.js') },
]

let drifted = false

for (const target of targets) {
  const result = await build({
    ...common,
    entryPoints: [target.entry],
    outfile: target.out,
    write: !check,
  })

  if (!check) continue

  const built = result.outputFiles?.[0]?.text ?? ''
  const existing = existsSync(target.out) ? readFileSync(target.out, 'utf8') : ''
  if (built !== existing) {
    drifted = true
    console.error(`drift: ${target.out} does not match its source`)
  }
}

if (check) {
  if (drifted) {
    console.error('\nThe local bundle is out of date. Run: npm run cockpit:build')
    process.exit(1)
  }
  console.log('✔ The local bundle matches its source.')
} else {
  for (const target of targets) {
    const size = readFileSync(target.out, 'utf8').length
    console.log(`  ${target.out.replace(OUT, 'public')}  ${(size / 1024).toFixed(1)} KB`)
  }
  // A tiny manifest, so the page can show what it is running without a build
  // stamp baked into the bundle itself.
  writeFileSync(
    join(OUT, 'build.json'),
    `${JSON.stringify({ builtAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  )
  console.log('✔ Bundled with no external dependencies.')
}
