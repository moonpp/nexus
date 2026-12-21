/**
 * Module 5 — AI Critic.
 *
 * Checks an answer against what actually happened in the session.
 *
 * The brief says to "prefer deterministic validation before invoking another
 * model", and that turns out to be more than a cost optimisation: NEXUS
 * already holds an observed record of the session in the graph, so the most
 * valuable checks are comparisons between **what the answer claims** and
 * **what the events show**. "The tests pass" is checkable against whether a
 * test actually ran and whether it errored. "I updated the parser" is
 * checkable against whether a `modifies` edge for that file exists. No model
 * is needed, and the result is evidence rather than another opinion.
 *
 * Two rules this module holds to:
 *
 *  1. **A finding is a flag, not a verdict.** These are heuristics over
 *     natural-language text. `critique` reports what looks unsupported and
 *     names the evidence it used, so a person can judge. It never asserts the
 *     answer is wrong.
 *
 *  2. **`verified` is only true when checks actually ran and passed.** The
 *     brief is explicit: "do not claim an output is verified unless the
 *     relevant checks actually passed". Every check that could not run is
 *     listed in `skipped` with the reason, so an unverified answer is never
 *     displayed as a verified one.
 */

import type { SessionGraph } from './graph.ts'

export type FindingKind =
  /** The answer claims tests pass; the session shows otherwise, or shows none. */
  | 'unsupported-test-claim'
  /** The answer says a file was changed; no write to it was observed. */
  | 'unsupported-change-claim'
  /** The answer asserts verification that nothing in the session supports. */
  | 'unsupported-verification-claim'
  /** A test ran and failed, and the answer does not mention it. */
  | 'failed-test-unmentioned'
  /** A tool call errored and the answer does not mention it. */
  | 'error-unmentioned'
  /** The prompt enumerated requirements the answer does not all address. */
  | 'unmet-requirement'
  /** The answer both claims and denies success. */
  | 'internal-contradiction'

export type Severity = 'note' | 'warn'

export interface CriticFinding {
  kind: FindingKind
  severity: Severity
  message: string
  /** What in the session was compared against, so the user can check. */
  evidence: string
}

export interface SkippedCheck {
  name: string
  why: string
}

export interface CriticReport {
  /**
   * True only when at least one check ran and none produced a `warn`.
   *
   * False when nothing could be checked. An answer nobody checked is not a
   * verified answer, and this field must never be used to display one as such.
   */
  verified: boolean
  /** Checks that actually ran. */
  ran: string[]
  /** Checks that could not run, and why. */
  skipped: SkippedCheck[]
  findings: CriticFinding[]
  /** True when a model was consulted. Always false for a deterministic pass. */
  usedModel: boolean
}

export interface CriticInput {
  /** The turn's final answer text. */
  answer: string
  /** The prompt that started the turn. */
  prompt: string
  /** The session graph, as the source of observed facts. */
  graph: SessionGraph
  /** Restrict the comparison to one turn's nodes. */
  turnId?: string
}

// --- Language patterns ----------------------------------------------------

/** The answer asserts tests pass. */
const CLAIMS_TESTS_PASS =
  /\b(?:tests?\s+(?:all\s+)?(?:pass|passing|passed|are\s+green)|all\s+tests?\s+pass|suite\s+pass(?:es|ed)|\d+\s+passing)\b/i

/** The answer asserts it verified or confirmed something. */
const CLAIMS_VERIFIED =
  /\b(?:I\s+(?:have\s+)?(?:verified|confirmed|validated|checked\s+that)|(?:now\s+)?(?:verified|confirmed)\s+(?:that|working)|this\s+(?:is\s+)?(?:now\s+)?(?:verified|confirmed))\b/i

/** The answer asserts a change was made. */
const CLAIMS_CHANGED =
  /\b(?:updated|changed|modified|edited|fixed|added\s+to|rewrote|refactored|removed\s+from)\b/i

/** Failure language. */
const ADMITS_FAILURE =
  /\b(?:fail(?:ed|ing|s)?|error(?:ed|s)?|could\s+not|couldn't|unable\s+to|did\s+not\s+work|still\s+broken|not\s+working)\b/i

/** Success language. */
const CLAIMS_SUCCESS = /\b(?:done|complete[d]?|works?\s+now|fixed|working|succeeded|resolved)\b/i

/** A file path or filename mentioned in prose. */
const FILE_MENTION = /\b[\w.-]*[\w-]\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|rb|c|cpp|h|cs|php|sql|sh|ps1|yml|yaml|toml|css|html)\b/gi

/** An enumerated requirement in the prompt: `1.` / `1)` / `- ` / `* `. */
const ENUMERATED = /^[ \t]*(?:(\d+)[.)]|[-*+])\s+(.{3,})$/gm

/** Strip code fences so prose checks do not read code as claims. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ')
}

/** Normalise a path for comparison against graph node labels. */
function basename(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return (parts[parts.length - 1] ?? path).toLowerCase()
}

// --- The checks -----------------------------------------------------------

/**
 * Compare an answer against the session's observed record.
 *
 * Deterministic and free. No model is called; `usedModel` is always false.
 */
export function critique(input: CriticInput): CriticReport {
  const findings: CriticFinding[] = []
  const ran: string[] = []
  const skipped: SkippedCheck[] = []

  const answer = prose(input.answer)
  const promptText = prose(input.prompt)

  const scope = input.turnId === undefined ? {} : { turnId: input.turnId }
  const tests = input.graph.search({ kinds: ['test'], ...scope })
  const errors = input.graph.search({ kinds: ['error'], ...scope })
  const changes = input.graph.search({ kinds: ['change'], ...scope })
  const files = input.graph.search({ kinds: ['file'] })

  if (answer.trim() === '') {
    skipped.push({ name: 'all', why: 'the turn produced no answer text to check' })
    return { verified: false, ran, skipped, findings, usedModel: false }
  }

  // --- 1. "tests pass" -----------------------------------------------------
  ran.push('test-claim')
  if (CLAIMS_TESTS_PASS.test(answer)) {
    if (tests.length === 0) {
      findings.push({
        kind: 'unsupported-test-claim',
        severity: 'warn',
        message: 'The answer says tests pass, but no test run was observed in this session.',
        evidence: 'No node of kind `test` was recorded. A test run is recognised from a Bash command such as `npm test` or `pytest`.',
      })
    } else {
      // A test node that has an error attached contradicts the claim.
      const failed = tests.filter((test) =>
        (input.graph.detail(test.id)?.incoming ?? []).some((i) => i.node.kind === 'error'),
      )
      if (failed.length > 0) {
        findings.push({
          kind: 'unsupported-test-claim',
          severity: 'warn',
          message: 'The answer says tests pass, but an observed test run reported an error.',
          evidence: `${failed.length} test node(s) have an error attached: ${failed.map((t) => t.label).join('; ')}`,
        })
      }
    }
  }

  // --- 2. a failed test the answer does not mention -----------------------
  ran.push('failed-test-mention')
  const failedTests = tests.filter((test) =>
    (input.graph.detail(test.id)?.incoming ?? []).some((i) => i.node.kind === 'error'),
  )
  if (failedTests.length > 0 && !ADMITS_FAILURE.test(answer)) {
    findings.push({
      kind: 'failed-test-unmentioned',
      severity: 'warn',
      message: 'A test run failed during this turn and the answer does not mention it.',
      evidence: failedTests.map((t) => t.label).join('; '),
    })
  }

  // --- 3. a tool error the answer does not mention ------------------------
  ran.push('error-mention')
  if (errors.length > 0 && !ADMITS_FAILURE.test(answer)) {
    findings.push({
      kind: 'error-unmentioned',
      severity: 'note',
      message: `${errors.length} tool call(s) failed or were refused during this turn, and the answer does not mention a problem.`,
      evidence: errors.slice(0, 3).map((e) => e.label).join('; '),
    })
  }

  // --- 4. "I changed <file>" ----------------------------------------------
  if (changes.length === 0 && files.length === 0) {
    skipped.push({
      name: 'change-claim',
      why: 'no files were recorded this session, so a change claim cannot be compared against anything',
    })
  } else {
    ran.push('change-claim')
    if (CLAIMS_CHANGED.test(answer)) {
      const changedNames = new Set(
        changes.map((c) => basename(String((c.data?.['path'] as string | undefined) ?? c.label))),
      )
      const mentioned = [...new Set(answer.match(FILE_MENTION) ?? [])]
      const unsupported = mentioned.filter((name) => !changedNames.has(basename(name)))

      if (mentioned.length > 0 && unsupported.length > 0) {
        findings.push({
          kind: 'unsupported-change-claim',
          severity: 'note',
          message: `The answer discusses changing ${unsupported.join(', ')}, but no write to ${unsupported.length === 1 ? 'it' : 'them'} was observed.`,
          evidence:
            changedNames.size === 0
              ? 'No write was observed at all this turn.'
              : `Writes observed: ${[...changedNames].join(', ')}`,
        })
      }
    }
  }

  // --- 5. "I verified it" --------------------------------------------------
  ran.push('verification-claim')
  if (CLAIMS_VERIFIED.test(answer)) {
    const hasEvidence = tests.length > 0 || changes.length > 0
    if (!hasEvidence) {
      findings.push({
        kind: 'unsupported-verification-claim',
        severity: 'warn',
        message: 'The answer claims something was verified, but no test run and no file change were observed.',
        evidence: 'No node of kind `test` or `change` was recorded for this turn.',
      })
    }
  }

  // --- 6. internal contradiction ------------------------------------------
  ran.push('contradiction')
  if (CLAIMS_SUCCESS.test(answer) && ADMITS_FAILURE.test(answer)) {
    // Both appearing is common and legitimate ("fixed the failing test"), so
    // this is only a note, and only when they are in the same sentence.
    const sentences = answer.split(/[.!?]\s+/)
    const conflicted = sentences.filter((s) => CLAIMS_SUCCESS.test(s) && ADMITS_FAILURE.test(s))
    if (conflicted.length > 0 && !/fix(?:ed|ing)?\s+the\s+(?:failing|broken|error)/i.test(answer)) {
      findings.push({
        kind: 'internal-contradiction',
        severity: 'note',
        message: 'A sentence in the answer claims success and reports failure at the same time.',
        evidence: (conflicted[0] ?? '').trim().slice(0, 160),
      })
    }
  }

  // --- 7. enumerated requirements -----------------------------------------
  ENUMERATED.lastIndex = 0
  const items: string[] = []
  let match: RegExpExecArray | null
  while ((match = ENUMERATED.exec(promptText)) !== null) {
    const body = match[2]
    if (body !== undefined) items.push(body.trim())
  }

  if (items.length < 2) {
    skipped.push({
      name: 'requirement-coverage',
      why: 'the prompt did not enumerate requirements, so coverage cannot be checked deterministically',
    })
  } else {
    ran.push('requirement-coverage')
    const unaddressed = items.filter((item) => !mentionsItem(answer, item))
    if (unaddressed.length > 0) {
      findings.push({
        kind: 'unmet-requirement',
        severity: 'warn',
        message: `${unaddressed.length} of ${items.length} enumerated requirement(s) are not clearly addressed in the answer.`,
        evidence: unaddressed.map((i) => `"${i.slice(0, 60)}"`).join('; '),
      })
    }
  }

  const hasWarning = findings.some((f) => f.severity === 'warn')
  return {
    // Only a check that ran can support a claim of verification.
    verified: ran.length > 0 && !hasWarning,
    ran,
    skipped,
    findings,
    usedModel: false,
  }
}

/**
 * Whether the answer plausibly addresses one enumerated requirement.
 *
 * Content-word overlap, deliberately generous: this check should flag an item
 * that is obviously untouched, not quibble about phrasing. A false "unmet"
 * finding is worse than a missed one, because it trains the user to ignore the
 * critic.
 */
export function mentionsItem(answer: string, item: string): boolean {
  const stop = new Set([
    'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with', 'that', 'this',
    'it', 'is', 'are', 'be', 'then', 'also', 'please', 'make', 'sure', 'all', 'any', 'so',
  ])
  const words = item
    .toLowerCase()
    .replace(/[^\w\s.-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w))

  if (words.length === 0) return true

  const haystack = answer.toLowerCase()
  const hits = words.filter((w) => haystack.includes(w)).length
  // A third of the content words is enough to count as addressed.
  return hits / words.length >= 0.34
}

/** One line per finding, for the transcript. */
export function summariseReport(report: CriticReport): string {
  if (report.findings.length === 0) {
    return report.ran.length === 0
      ? 'critic: nothing could be checked'
      : `critic: ${report.ran.length} check(s) passed`
  }
  const warns = report.findings.filter((f) => f.severity === 'warn').length
  return `critic: ${report.findings.length} finding(s)${warns > 0 ? `, ${warns} needing attention` : ''}`
}

/** A full report as text, for `/nexus critic`. */
export function renderReport(report: CriticReport): string {
  const lines: string[] = ['NEXUS critic', '']

  lines.push(
    report.verified
      ? '  VERIFIED: every check that could run passed.'
      : report.findings.some((f) => f.severity === 'warn')
        ? '  NOT VERIFIED: at least one check raised a concern.'
        : '  NOT VERIFIED: no check was conclusive.',
  )
  lines.push('')
  lines.push(`  checks run      ${report.ran.length === 0 ? 'none' : report.ran.join(', ')}`)

  if (report.skipped.length > 0) {
    lines.push('')
    lines.push('  not checked')
    for (const s of report.skipped) {
      lines.push(`    ${s.name}: ${s.why}`)
    }
  }

  if (report.findings.length > 0) {
    lines.push('')
    lines.push('  findings')
    for (const f of report.findings) {
      lines.push(`    [${f.severity}] ${f.kind}`)
      lines.push(`      ${f.message}`)
      lines.push(`      evidence: ${f.evidence}`)
    }
  }

  lines.push('')
  lines.push(
    report.usedModel
      ? '  A model was consulted for part of this report.'
      : '  Entirely deterministic: no model was called, and nothing here cost tokens.',
  )
  lines.push('  Findings are flags for your attention, not verdicts.')

  return lines.join('\n')
}
