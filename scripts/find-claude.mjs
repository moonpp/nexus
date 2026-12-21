/**
 * Locate a runnable `claude` executable, preferring the NEWEST one installed.
 *
 * Several copies legitimately coexist: the Desktop app bundles its own inside
 * an MSIX package, the native installer puts one in `~/.local/bin`, and there
 * may be an npm global or a PATH entry.
 *
 * Picking the newest matters more than it sounds. `CLAUDE_CODE_EXECPATH` names
 * the binary the *current session* started with, which goes stale the moment
 * Claude Code is updated under a long-running session — an earlier version of
 * this script trusted it and reported 2.1.270 while 2.1.295 sat installed and
 * unused. So every candidate is version-probed and the highest wins.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude'

/** Semver-ish compare. Negative when `a` is newer, for descending sorts. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** The CLI's reported version, or null when it cannot be run. */
export function claudeVersion(exe) {
  try {
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 180_000 })
    return out.trim().split(/\s+/)[0] ?? null
  } catch {
    return null
  }
}

function pathCandidates() {
  const found = []
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  try {
    const out = execFileSync(cmd, ['claude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim()
      if (p.length > 0 && existsSync(p)) found.push({ exe: p, source: 'PATH' })
    }
  } catch {
    // not on PATH
  }
  return found
}

function nativeCandidates() {
  const found = []
  const launcher = join(homedir(), '.local', 'bin', EXE)
  if (existsSync(launcher)) found.push({ exe: launcher, source: 'native install (~/.local/bin)' })

  const versions = join(homedir(), '.local', 'share', 'claude', 'versions')
  if (existsSync(versions)) {
    let names = []
    try {
      names = readdirSync(versions).sort(compareVersions)
    } catch {
      names = []
    }
    for (const name of names) {
      // A version directory may hold the binary, or itself be the binary.
      for (const candidate of [join(versions, name, EXE), join(versions, name)]) {
        if (existsSync(candidate)) {
          found.push({ exe: candidate, source: `native install (versions/${name})` })
          break
        }
      }
    }
  }
  return found
}

function desktopCandidates() {
  const found = []
  const root = join(homedir(), 'AppData', 'Local', 'Packages')
  if (!existsSync(root)) return found

  let packages = []
  try {
    packages = readdirSync(root).filter((n) => n.startsWith('Claude'))
  } catch {
    return found
  }

  for (const pkg of packages) {
    const base = join(root, pkg, 'LocalCache', 'Roaming', 'Claude', 'claude-code')
    if (!existsSync(base)) continue
    let versions = []
    try {
      versions = readdirSync(base).sort(compareVersions)
    } catch {
      continue
    }
    for (const v of versions) {
      const exe = join(base, v, EXE)
      if (existsSync(exe)) found.push({ exe, source: `Desktop app (${v})` })
    }
  }
  return found
}

function envCandidate() {
  const p = process.env.CLAUDE_CODE_EXECPATH
  // Labelled so a stale value is visible rather than silently authoritative.
  return p && existsSync(p) ? [{ exe: p, source: 'CLAUDE_CODE_EXECPATH (this session)' }] : []
}

/**
 * Every `claude` this machine has, newest first, each with its version.
 * @returns {{exe: string, source: string, version: string | null}[]}
 */
export function findAllClaude() {
  const seen = new Set()
  const candidates = []
  for (const c of [...envCandidate(), ...pathCandidates(), ...nativeCandidates(), ...desktopCandidates()]) {
    const key = c.exe.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(c)
  }

  const probed = candidates.map((c) => ({ ...c, version: claudeVersion(c.exe) }))
  // Runnable ones first, then by version descending.
  probed.sort((a, b) => {
    if ((a.version === null) !== (b.version === null)) return a.version === null ? 1 : -1
    if (a.version === null || b.version === null) return 0
    return compareVersions(a.version, b.version)
  })
  return probed
}

/**
 * The newest runnable `claude`.
 * @returns {{exe: string, source: string, version: string | null} | null}
 */
export function findClaude() {
  const all = findAllClaude()
  return all.find((c) => c.version !== null) ?? all[0] ?? null
}

/** True when `version` is at least `minimum`. */
export function atLeast(version, minimum) {
  if (!version) return false
  return compareVersions(version, minimum) <= 0
}

/** Minimum Claude Code version that can load mods, per the official docs. */
export const MODS_MINIMUM_DESKTOP = '2.1.286'
export const MODS_MINIMUM_TERMINAL = '2.1.287'
