/**
 * Module 6 — Guardian.
 *
 * Pure analysis of tool calls. The hook layer turns a finding into a question,
 * a refusal, or a log line.
 *
 * The governing rule of this module is that **Guardian only ever makes a
 * decision stricter**. A mod is allowed to approve a tool call before the user
 * is asked — the documentation is explicit that a `tool.check` hook can return
 * `allow`, and can even approve a call a `PreToolUse` hook blocked. Guardian
 * must never use that power. The brief requires it ("never bypass
 * administrator security controls", "never automatically approve high-risk
 * operations"), and it is also the only way a safety module can be trusted:
 * a guard that can unlock doors is not a guard.
 *
 * `tighten()` below is the single place a decision is produced, and it is
 * monotonic by construction. `guardian.node.test.ts` asserts that property
 * over every input combination.
 */

import { findSecrets, type SecretSpan } from '../kernel/redact.ts'

export type Severity =
  /** Worth recording; no interruption. */
  | 'note'
  /** The user should be asked before this runs. */
  | 'warn'
  /** Should not run. */
  | 'critical'

export interface Finding {
  rule: string
  severity: Severity
  /** Shown to the user, and to Claude when the call is refused. */
  message: string
}

/** The engine's permission decision. Ordered from most to least permissive. */
export type Decision = 'allow' | 'ask' | 'deny'

const DECISION_RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * Combine the engine's decision with Guardian's, never loosening it.
 *
 * This is the module's load-bearing function. Whatever the rules, the
 * permission mode, the settings hooks and managed settings decided, Guardian
 * can only move the result toward `deny`.
 */
export function tighten(engineDecision: Decision, guardianWants: Decision): Decision {
  return DECISION_RANK[guardianWants] > DECISION_RANK[engineDecision] ? guardianWants : engineDecision
}

/** What the user configured for a class of finding. */
export type GuardianAction = 'ask' | 'deny' | 'warn'

/**
 * The decision a warning justifies under a configured action.
 *
 * `warn` means exactly that: say something, interrupt nothing. It had been
 * treated as `ask`, so a user who asked only to be told was still stopped on
 * every match — and the two halves of Guardian disagreed, because the refusal
 * path already honoured `warn`.
 *
 * A *critical* finding is unaffected: `decisionFor` denies those whatever is
 * passed here. `warn` turns off the interruption for warnings, not the
 * protection against the handful of commands that cannot be undone.
 */
export function onWarnFor(action: GuardianAction): Decision {
  if (action === 'deny') return 'deny'
  if (action === 'warn') return 'allow'
  return 'ask'
}

/** Rules governed by the `outsideProject` setting rather than by `destructiveCommands`. */
const PATH_RULES: ReadonlySet<string> = new Set(['outside-project', 'sensitive-path'])

/**
 * The decision Guardian wants for a set of findings, honouring BOTH settings.
 *
 * The two classes are judged separately and the stricter result wins, so
 * `outsideProject` governs where a write lands and `destructiveCommands`
 * governs what a command does. Judging them together, as a single `onWarn`,
 * silently ignored whichever setting was not consulted.
 */
export function wantedDecision(
  findings: readonly Finding[],
  actions: { destructiveCommands: GuardianAction; outsideProject: GuardianAction },
): Decision {
  const path = findings.filter((f) => PATH_RULES.has(f.rule))
  const rest = findings.filter((f) => !PATH_RULES.has(f.rule))
  return tighten(
    decisionFor(path, onWarnFor(actions.outsideProject)),
    decisionFor(rest, onWarnFor(actions.destructiveCommands)),
  )
}

/** The strictest decision a set of findings justifies. */
export function decisionFor(findings: readonly Finding[], onWarn: Decision = 'ask'): Decision {
  let decision: Decision = 'allow'
  for (const f of findings) {
    if (f.severity === 'critical') decision = tighten(decision, 'deny')
    else if (f.severity === 'warn') decision = tighten(decision, onWarn)
  }
  return decision
}

// --- Destructive shell commands ------------------------------------------

interface CommandRule {
  rule: string
  pattern: RegExp
  severity: Severity
  message: string
}

/**
 * Patterns are written against the raw command string, which is a heuristic
 * and not a sandbox. A determined command can evade any of these (via a
 * variable, an alias, base64, a script file). They are a seatbelt for an
 * accident, not a security boundary — the real boundary is Claude Code's own
 * permission system, which Guardian can only tighten, plus branch protection
 * on your Git host for the repository rules.
 */
const COMMAND_RULES: readonly CommandRule[] = [
  {
    rule: 'rm-recursive-root',
    // rm -rf targeting /, a drive root, ~, or an unexpanded variable.
    pattern: /\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*f?[a-zA-Z]*\s+(?:\/\s*$|\/\s|~\s*$|~\/\s*$|[A-Za-z]:[\\/]\s*$|\$\{?\w+\}?\s*$)/,
    severity: 'critical',
    message: 'Recursive delete of a filesystem root, home directory, or an unexpanded variable. If the variable is empty this erases everything reachable.',
  },
  {
    rule: 'rm-recursive',
    pattern: /\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR]/,
    severity: 'warn',
    message: 'Recursive delete. Check the target path before allowing it.',
  },
  {
    rule: 'git-push-force',
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?!-with-lease)|\s-f\b)/,
    severity: 'warn',
    message: 'Force push. This can discard commits another person pushed. `--force-with-lease` is the safer form.',
  },
  {
    rule: 'git-reset-hard',
    pattern: /\bgit\s+reset\s+(?:[^\n]*\s)?--hard\b/,
    severity: 'warn',
    message: 'Hard reset discards uncommitted work in the working tree, with no way back.',
  },
  {
    rule: 'git-clean-force',
    pattern: /\bgit\s+clean\b[^\n]*-[a-zA-Z]*[fd]/,
    severity: 'warn',
    message: 'git clean -fd deletes untracked files permanently, including ones never committed.',
  },
  {
    rule: 'git-checkout-discard',
    pattern: /\bgit\s+(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)/,
    severity: 'warn',
    message: 'Discards all uncommitted changes in the working tree.',
  },
  {
    rule: 'git-branch-delete-force',
    pattern: /\bgit\s+(?:branch\s+-D|push\s+\S+\s+--delete)\b/,
    severity: 'warn',
    message: 'Force-deletes a branch, including unmerged commits.',
  },
  {
    rule: 'git-history-rewrite',
    pattern: /\bgit\s+(?:filter-branch|filter-repo)\b|\bgit\s+rebase\b[^\n]*\s--root\b/,
    severity: 'warn',
    message: 'Rewrites repository history. Every existing clone diverges.',
  },
  {
    rule: 'db-destructive',
    pattern: /\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM\s+\w+\s*(?:;|$))/i,
    severity: 'warn',
    message: 'Destructive database statement. A DELETE with no WHERE clause removes every row.',
  },
  {
    rule: 'disk-write',
    pattern: /\b(?:mkfs(?:\.\w+)?|fdisk|diskpart)\b|\bdd\s+[^\n]*\bof=\/dev\//,
    severity: 'critical',
    message: 'Writes directly to a disk device or formats a filesystem. This destroys data outside any project.',
  },
  {
    rule: 'chmod-world-writable',
    pattern: /\bchmod\s+(?:-[a-zA-Z]+\s+)*777\b/,
    severity: 'warn',
    message: 'Makes files world-writable, which is almost never intended.',
  },
  {
    rule: 'pipe-to-shell',
    pattern: /\b(?:curl|wget|iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|k|fi|)sh\b/i,
    severity: 'warn',
    message: 'Downloads a script and executes it unseen. Fetch it, read it, then run it.',
  },
  {
    rule: 'force-install-global',
    pattern: /\bnpm\s+(?:install|i)\b[^\n]*\s-g\b[^\n]*--force|\bsudo\s+npm\b/,
    severity: 'note',
    message: 'Global install with elevated rights or --force changes state outside the project.',
  },
  {
    rule: 'history-clear',
    pattern: /\bhistory\s+-c\b|\b(?:>|>\s*)~?\/?\.bash_history\b/,
    severity: 'note',
    message: 'Clears shell history.',
  },
]

/** Findings for one shell command. */
export function inspectCommand(command: string): Finding[] {
  const findings: Finding[] = []
  for (const rule of COMMAND_RULES) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(command)) {
      findings.push({ rule: rule.rule, severity: rule.severity, message: rule.message })
    }
  }

  // A critical finding makes its weaker relative redundant.
  if (findings.some((f) => f.rule === 'rm-recursive-root')) {
    return findings.filter((f) => f.rule !== 'rm-recursive')
  }
  return findings
}

// --- Paths ----------------------------------------------------------------

/** Normalise a path for comparison: forward slashes, no trailing slash, case-folded on Windows. */
export function normalisePath(path: string, caseInsensitive = true): string {
  let p = path.replace(/\\/g, '/')
  // Collapse `.` and `..` segments so `root/../etc` cannot masquerade as inside.
  const segments: string[] = []
  const isAbsolute = /^(?:[A-Za-z]:)?\//.test(p)
  const drive = /^([A-Za-z]:)/.exec(p)?.[1] ?? ''
  for (const segment of p.replace(/^([A-Za-z]:)/, '').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (segments.length > 0) segments.pop()
      continue
    }
    segments.push(segment)
  }
  p = `${drive}${isAbsolute ? '/' : ''}${segments.join('/')}`
  p = p.replace(/\/+$/, '')
  return caseInsensitive ? p.toLowerCase() : p
}

/** True when `target` is the project root or sits beneath it. */
export function isInsideProject(target: string, projectRoot: string, caseInsensitive = true): boolean {
  if (projectRoot.trim() === '') return true // unknown root: do not raise a finding we cannot justify
  const root = normalisePath(projectRoot, caseInsensitive)
  const path = normalisePath(target, caseInsensitive)
  if (root === '') return true
  return path === root || path.startsWith(`${root}/`)
}

/** Paths that are sensitive even inside a project. */
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[\w.-]+)?|\.npmrc|\.netrc|id_[a-z0-9]+|\.pem|credentials|\.aws\/|\.ssh\/|\.git\/config)(?:$|\/)/i

export interface PathCheckOptions {
  projectRoot: string
  /** Windows and macOS default filesystems are case-insensitive. */
  caseInsensitive?: boolean
}

/** Findings for a write to `path`. */
export function inspectWritePath(path: string, options: PathCheckOptions): Finding[] {
  const findings: Finding[] = []
  const caseInsensitive = options.caseInsensitive ?? true

  if (!isInsideProject(path, options.projectRoot, caseInsensitive)) {
    findings.push({
      rule: 'outside-project',
      severity: 'warn',
      message: `Writes outside the project root (${options.projectRoot}): ${path}`,
    })
  }

  if (SENSITIVE_PATH.test(path.replace(/\\/g, '/'))) {
    findings.push({
      rule: 'sensitive-path',
      severity: 'warn',
      message: `Touches a credential-bearing file: ${path}`,
    })
  }

  return findings
}

// --- Secrets in what Claude is about to write -----------------------------

/**
 * Findings for secret-shaped content a tool call would write out.
 *
 * This catches the accident the brief names: a key pasted into a file, a
 * commit message, or a command line. It reports; it does not rewrite the
 * call, because silently altering what gets written would be worse than
 * asking.
 */
export function inspectForSecrets(text: string, where: string): Finding[] {
  const spans: SecretSpan[] = findSecrets(text)
  if (spans.length === 0) return []

  const rules = [...new Set(spans.map((s) => s.rule))].join(', ')
  return [
    {
      rule: 'secret-exposure',
      severity: 'warn',
      message: `${spans.length} secret-shaped value(s) in ${where} (${rules}). Use an environment variable or a secret store instead of a literal.`,
    },
  ]
}

// --- The whole call -------------------------------------------------------

export interface ToolCallView {
  tool: string
  /** The tool's arguments, as fields of the event. */
  args: Readonly<Record<string, unknown>>
}

export interface GuardianOptions {
  projectRoot: string
  caseInsensitive?: boolean
  /** Check argument text for secret-shaped values. */
  scanForSecrets: boolean
}

function stringArg(args: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = args[key]
  return typeof v === 'string' ? v : null
}

/**
 * Inspect one tool call.
 *
 * Tool argument names are the built-in tools' own (`command` for Bash,
 * `file_path` for Edit and Write), taken from the documented tool input
 * schemas rather than guessed. An unrecognised tool produces no findings:
 * Guardian does not speculate about a tool it does not know.
 */
export function inspectToolCall(call: ToolCallView, options: GuardianOptions): Finding[] {
  const findings: Finding[] = []
  const pathOptions: PathCheckOptions = { projectRoot: options.projectRoot }
  if (options.caseInsensitive !== undefined) pathOptions.caseInsensitive = options.caseInsensitive

  if (call.tool === 'Bash') {
    const command = stringArg(call.args, 'command')
    if (command !== null) {
      findings.push(...inspectCommand(command))
      if (options.scanForSecrets) {
        findings.push(...inspectForSecrets(command, 'a shell command'))
      }
    }
  }

  if (call.tool === 'Write' || call.tool === 'Edit' || call.tool === 'NotebookEdit') {
    const path = stringArg(call.args, 'file_path') ?? stringArg(call.args, 'notebook_path')
    if (path !== null) findings.push(...inspectWritePath(path, pathOptions))

    if (options.scanForSecrets) {
      const content = stringArg(call.args, 'content') ?? stringArg(call.args, 'new_string') ?? stringArg(call.args, 'new_source')
      if (content !== null) findings.push(...inspectForSecrets(content, path ?? 'a file write'))
    }
  }

  return dedupe(findings)
}

function dedupe(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>()
  const out: Finding[] = []
  for (const f of findings) {
    if (seen.has(f.rule)) continue
    seen.add(f.rule)
    out.push(f)
  }
  return out
}

/** A single line summarising findings, for the transcript. */
export function summariseFindings(findings: readonly Finding[]): string {
  if (findings.length === 0) return 'no findings'
  const worst = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'warn')
      ? 'warn'
      : 'note'
  return `${worst}: ${findings.map((f) => f.rule).join(', ')}`
}
