/**
 * Module 9 — Research Verifier.
 *
 * Links what an answer asserts to what the session actually read.
 *
 * The brief asks for four categories, and they map onto evidence the graph
 * already holds first-hand:
 *
 *   - **Direct evidence** — the claim names a source this session actually
 *     read: a file with a `reads-from` edge, or a URL a web tool fetched.
 *   - **Derived conclusion** — the claim names no source, but the session did
 *     read something, so it may rest on that. Reported as derived, never as
 *     direct.
 *   - **Unsupported assertion** — the claim names a source the session never
 *     read, or asserts a checkable fact with nothing behind it.
 *   - **Contradicted** — the session observed something that conflicts with
 *     the claim, such as a failing test under a claim that tests pass.
 *
 * ## Never fabricate a citation
 *
 * The brief's hardest requirement: *"never fabricate citations or evidence
 * relationships."* So this module only ever cites a node that is **already in
 * the graph**, put there by a real tool call. It cannot mint a source. If a
 * claim names `docs/spec.md` and nothing read that file, the result is an
 * `unsupported` classification naming the gap — never a citation to a file
 * NEXUS has not seen. `evidence` is always a list of graph node ids, so every
 * citation is traceable back to the tool call that produced it.
 *
 * ## What this is not
 *
 * Claim extraction from prose is a heuristic. A classification here is a
 * pointer for a person to check, not a truth value, and `renderProvenance`
 * says so. The module is useful because its *evidence* is exact even when its
 * *claim detection* is approximate.
 */

import type { GraphNode, SessionGraph } from './graph.ts'

export type ClaimClass = 'direct-evidence' | 'derived' | 'unsupported' | 'contradicted'

export interface EvidenceRef {
  /** The graph node that supports or contradicts the claim. */
  nodeId: string
  kind: GraphNode['kind']
  /** The node's label — a path, a URL, a command. */
  label: string
  /** Where this came from, so a reader can go and look. */
  location: string | null
  /** Whether this node supports the claim or contradicts it. */
  relation: 'supports' | 'contradicts'
  /** Why NEXUS connected the two. */
  basis: string
}

export interface Claim {
  /** The sentence as it appeared in the answer. */
  text: string
  classification: ClaimClass
  evidence: EvidenceRef[]
  /** Sources the claim names that the session never read. */
  missingSources: string[]
  /** One line explaining the classification. */
  reason: string
}

export interface ProvenanceReport {
  claims: Claim[]
  counts: Record<ClaimClass, number>
  /** Sources the session actually read, for the report's footer. */
  sourcesRead: { label: string; kind: GraphNode['kind'] }[]
  /** True when there was nothing assertive to classify. */
  empty: boolean
}

/** A sentence that asserts a checkable fact rather than describing an action. */
const ASSERTIVE =
  /\b(?:is|are|was|were|has|have|does|do|will|shows?|says?|means?|returns?|contains?|requires?|supports?|confirms?|indicates?|according to|documented|specified|defined)\b/i

/**
 * Sentences that are not research claims: narration of work done, and
 * presentational lead-ins such as "Here is the config:".
 */
const NARRATION =
  /^\s*(?:I\s|I'(?:ve|ll|m)\s|Let me\s|Now\s+I\s|Next\s+I\s|Here\s+(?:is|are)\s|Here'?s\s|Below\s+(?:is|are)\s|The\s+following\s)/i

/** A sentence ending in a colon introduces something; it asserts nothing. */
const LEAD_IN = /:\s*$/

/** A file or path mentioned in prose. */
const FILE_MENTION =
  /\b[\w.-]*[\w-]\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|txt|py|go|rs|java|rb|c|cpp|h|cs|php|sql|sh|ps1|yml|yaml|toml|css|html)\b/gi

/** A URL mentioned in prose. */
const URL_MENTION = /\bhttps?:\/\/[^\s)\]}>,;'"]+/gi

/** The answer asserts a test outcome. */
const TEST_CLAIM = /\b(?:tests?\s+(?:all\s+)?(?:pass|passing|passed)|all\s+tests?\s+pass|suite\s+pass(?:es|ed))\b/i

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ')
}

/** Split prose into sentences, keeping list items whole. */
export function sentences(text: string): string[] {
  return splitSentences(text).filter((s) => s.length > 15)
}

/** Split without a length floor, so a short but checkable claim survives. */
function splitSentences(text: string): string[] {
  return stripCode(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/**
 * Whether a sentence is worth classifying.
 *
 * A length floor keeps vacuous fragments out ("It is fine."), but a sentence
 * matching a specifically checkable pattern is accepted however short,
 * because "All tests pass." is exactly the kind of claim this module exists
 * for and it is fifteen characters long.
 */
function isCandidate(sentence: string): boolean {
  if (NARRATION.test(sentence)) return false
  if (LEAD_IN.test(sentence)) return false
  if (TEST_CLAIM.test(sentence)) return true
  return sentence.length > 15 && ASSERTIVE.test(sentence)
}

function basename(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/')
  return (parts[parts.length - 1] ?? path).toLowerCase()
}

/**
 * Sources the session demonstrably read.
 *
 * A file counts only when it has a `reads-from` edge: a file that was written
 * but never read is not evidence for a claim about its contents.
 */
export function sourcesRead(graph: SessionGraph): GraphNode[] {
  const out: GraphNode[] = []

  for (const file of graph.search({ kinds: ['file'] })) {
    const detail = graph.detail(file.id)
    if (detail === null) continue
    if (detail.incoming.some((i) => i.edge.kind === 'reads-from')) out.push(file)
  }

  // A URL or query node exists only because a web tool named it.
  out.push(...graph.search({ kinds: ['url', 'document'] }))
  return out
}

/** Did any observed test run fail? */
function failingTests(graph: SessionGraph): GraphNode[] {
  return graph
    .search({ kinds: ['test'] })
    .filter((test) => (graph.detail(test.id)?.incoming ?? []).some((i) => i.node.kind === 'error'))
}

/**
 * Classify each assertive sentence in an answer against the session's record.
 *
 * Pure. Every `EvidenceRef` points at a graph node that already existed, so
 * no citation can be invented.
 */
export function verify(args: { answer: string; graph: SessionGraph }): ProvenanceReport {
  const read = sourcesRead(args.graph)
  const readByName = new Map<string, GraphNode>()
  for (const node of read) {
    const key = typeof node.data?.['key'] === 'string' ? String(node.data['key']) : node.label
    readByName.set(basename(key.replace(/^(?:file|url|query):/, '')), node)
    readByName.set(node.label.toLowerCase(), node)
  }

  const failing = failingTests(args.graph)
  const tests = args.graph.search({ kinds: ['test'] })

  const claims: Claim[] = []

  for (const sentence of splitSentences(args.answer)) {
    if (!isCandidate(sentence)) continue

    const evidence: EvidenceRef[] = []
    const missing: string[] = []

    // --- sources the sentence names ------------------------------------
    const named = [
      ...new Set([...(sentence.match(FILE_MENTION) ?? []), ...(sentence.match(URL_MENTION) ?? [])]),
    ]

    for (const mention of named) {
      const node = readByName.get(basename(mention)) ?? readByName.get(mention.toLowerCase())
      if (node !== undefined) {
        evidence.push({
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          location: typeof node.data?.['key'] === 'string'
            ? String(node.data['key']).replace(/^(?:file|url|query):/, '')
            : null,
          relation: 'supports',
          basis: `the session read ${node.label}, and the claim names it`,
        })
      } else {
        missing.push(mention)
      }
    }

    // --- a test claim is checkable against observed runs ----------------
    let contradicted = false
    if (TEST_CLAIM.test(sentence)) {
      if (failing.length > 0) {
        contradicted = true
        for (const test of failing) {
          evidence.push({
            nodeId: test.id,
            kind: test.kind,
            label: test.label,
            location: null,
            relation: 'contradicts',
            basis: 'this observed test run reported an error',
          })
        }
      } else if (tests.length > 0) {
        for (const test of tests) {
          evidence.push({
            nodeId: test.id,
            kind: test.kind,
            label: test.label,
            location: null,
            relation: 'supports',
            basis: 'this test run was observed and reported no error',
          })
        }
      } else {
        missing.push('a test run')
      }
    }

    // --- classify --------------------------------------------------------
    let classification: ClaimClass
    let reason: string

    if (contradicted) {
      classification = 'contradicted'
      reason = 'The session observed something that conflicts with this claim.'
    } else if (missing.length > 0 && evidence.length === 0) {
      classification = 'unsupported'
      reason = `Names ${missing.join(', ')}, which this session never read.`
    } else if (evidence.some((e) => e.relation === 'supports')) {
      classification = 'direct-evidence'
      reason = 'The claim names a source this session actually read.'
    } else if (read.length > 0) {
      classification = 'derived'
      reason = 'No source is named. It may rest on what the session read, which NEXUS cannot confirm.'
    } else {
      classification = 'unsupported'
      reason = 'No source is named and this session read nothing that could support it.'
    }

    claims.push({ text: sentence, classification, evidence, missingSources: missing, reason })
  }

  const counts: Record<ClaimClass, number> = {
    'direct-evidence': 0,
    derived: 0,
    unsupported: 0,
    contradicted: 0,
  }
  for (const claim of claims) counts[claim.classification] += 1

  return {
    claims,
    counts,
    sourcesRead: read.map((n) => ({ label: n.label, kind: n.kind })),
    empty: claims.length === 0,
  }
}

/**
 * Write the report into the graph as `claim` and `evidence` nodes.
 *
 * This is what makes the graph's `claim`, `evidence`, `supports` and
 * `contradicts` kinds real rather than declared-but-unused. Every edge points
 * at a node that already existed, so nothing is fabricated: a `supports` edge
 * exists only where a tool call put the source in the graph first.
 */
export function recordProvenance(
  graph: SessionGraph,
  report: ProvenanceReport,
  args: { at: number; turnId?: string },
): { claimNodes: number; edges: number } {
  let claimNodes = 0
  let edges = 0

  for (const claim of report.claims) {
    // Only claims with evidence either way are worth a node; an unsupported
    // assertion is reported in the text and does not earn a graph citation.
    if (claim.evidence.length === 0) continue

    const node = graph.addNode({
      kind: 'claim',
      label: claim.text,
      at: args.at,
      ...(args.turnId === undefined ? {} : { turnId: args.turnId }),
      data: { classification: claim.classification, reason: claim.reason },
    })
    claimNodes += 1

    for (const ref of claim.evidence) {
      const edge = graph.addEdge({
        from: node.id,
        to: ref.nodeId,
        kind: ref.relation,
        // The source node is observed; the link from a sentence to it is a
        // text match, which is an inference.
        provenance: 'inferred',
        basis: ref.basis,
        at: args.at,
      })
      if (edge !== null) edges += 1
    }
  }

  return { claimNodes, edges }
}

const MARK: Record<ClaimClass, string> = {
  'direct-evidence': '=',
  derived: '~',
  unsupported: '?',
  contradicted: '✖',
}

/** `/nexus sources` — the provenance report. */
export function renderProvenance(report: ProvenanceReport): string {
  const lines: string[] = ['NEXUS research verifier', '']

  if (report.empty) {
    lines.push('  The last answer made no checkable factual claims.')
    lines.push('')
    lines.push('  A "claim" here is an assertive sentence about how something is,')
    lines.push('  not a description of work done. Narration such as "I updated the')
    lines.push('  parser" is checked by /nexus critic instead.')
    return lines.join('\n')
  }

  lines.push('  claims by support')
  lines.push(`    = direct evidence   ${report.counts['direct-evidence']}  (names a source this session read)`)
  lines.push(`    ~ derived           ${report.counts.derived}  (names no source; may rest on what was read)`)
  lines.push(`    ? unsupported       ${report.counts.unsupported}  (nothing in the session backs it)`)
  lines.push(`    ✖ contradicted      ${report.counts.contradicted}  (the session observed the opposite)`)

  // Worst first: a contradiction matters more than a supported claim.
  const order: ClaimClass[] = ['contradicted', 'unsupported', 'derived', 'direct-evidence']
  for (const group of order) {
    const inGroup = report.claims.filter((c) => c.classification === group)
    if (inGroup.length === 0) continue

    lines.push('')
    lines.push(`  ${MARK[group]} ${group}`)
    for (const claim of inGroup) {
      lines.push(`    "${claim.text.slice(0, 110)}${claim.text.length > 110 ? '…' : ''}"`)
      lines.push(`      ${claim.reason}`)
      for (const ref of claim.evidence) {
        const where = ref.location === null ? ref.label : ref.location
        lines.push(`      ${ref.relation === 'supports' ? '=' : '✖'} ${where}`)
        lines.push(`        ${ref.basis}`)
      }
      for (const missing of claim.missingSources) {
        lines.push(`      ? ${missing} — not read in this session`)
      }
    }
  }

  lines.push('')
  if (report.sourcesRead.length === 0) {
    lines.push('  This session read no files or URLs, so nothing could be cited.')
  } else {
    lines.push(`  sources this session read (${report.sourcesRead.length})`)
    for (const source of report.sourcesRead.slice(0, 12)) {
      lines.push(`    ${source.kind.padEnd(9)} ${source.label}`)
    }
  }

  lines.push('')
  lines.push('  Every citation above points at a tool call this session actually')
  lines.push('  made. NEXUS cannot cite a source it did not see. Claim detection is')
  lines.push('  a heuristic, so treat a classification as a pointer to check.')

  return lines.join('\n')
}

/** One line for the transcript. */
export function summariseProvenance(report: ProvenanceReport): string {
  if (report.empty) return 'verifier: no checkable claims'
  const bad = report.counts.contradicted + report.counts.unsupported
  return bad === 0
    ? `verifier: ${report.claims.length} claim(s), all supported or derived`
    : `verifier: ${bad} of ${report.claims.length} claim(s) unsupported or contradicted`
}
