/**
 * `npm run cockpit` — start the local journal viewer.
 *
 * Usage:
 *   npm run cockpit                        # <cwd>/.nexus/journal
 *   npm run cockpit -- <journal dir>
 *   npm run cockpit -- <journal dir> --port 7171
 *
 * The token is printed once, here, to the terminal that started the process.
 * That is the only time it is ever written anywhere: it is not logged with
 * requests, never put in a URL, and the browser holds it in an `HttpOnly`
 * cookie that page scripts cannot read.
 */

import { existsSync } from 'node:fs'

import { startCockpit, defaultRoot } from './server.ts'

const argv = process.argv.slice(2)

function flag(name: string): string | null {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return null
  return argv[i + 1] ?? null
}

const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1]?.startsWith('--')))
const root = positional[0] ?? defaultRoot(process.cwd())
const portFlag = flag('port')
const port = portFlag === null ? 0 : Number(portFlag)

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`cockpit: --port must be a port number, got ${JSON.stringify(portFlag)}`)
  process.exit(2)
}

if (!existsSync(root)) {
  console.error(`cockpit: no journal directory at ${root}`)
  console.error('')
  console.error('The journal is off by default. To turn it on, in a Claude Code session')
  console.error('with the NEXUS mod loaded:')
  console.error('')
  console.error('    /nexus journal on')
  console.error('')
  console.error('It then records each completed turn as one file, starting with your next')
  console.error('session. `/nexus journal where` prints the directory; pass it here.')
  process.exit(1)
}

const cockpit = await startCockpit({ root, port })

const line = '─'.repeat(68)
console.log(line)
console.log('  NEXUS cockpit — a read-only viewer for journal segments')
console.log(line)
console.log(`  open     ${cockpit.url}`)
console.log(`  token    ${cockpit.token}`)
console.log(`  journal  ${root}`)
console.log(`  bound to ${cockpit.address} only — nothing off this machine can reach it`)
console.log(line)
console.log('  Paste the token into the page once. It is not in the URL, so it')
console.log('  cannot leak through your shell history or the address bar.')
console.log('')
console.log('  Updates arrive when a journal segment is written, as a turn')
console.log('  completes. This is not a token-level live stream.')
console.log('')
console.log('  Ctrl+C to stop. Nothing is written: the cockpit only reads.')
console.log(line)

let closing = false
async function shutdown(signal: string): Promise<void> {
  if (closing) return
  closing = true
  console.log(`\ncockpit: ${signal} — closing`)
  await cockpit.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
