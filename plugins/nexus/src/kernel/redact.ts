/**
 * Secret detection and redaction.
 *
 * Used in two places with different risk profiles:
 *  - Graph records and logs: redaction is ON by default. Nothing secret-shaped
 *    should ever reach disk.
 *  - Tool results Claude reads: redaction is OFF by default, because replacing
 *    bytes in a result can break a legitimate task (a test that asserts on a
 *    token, a config file being edited). The brief calls for redaction "without
 *    corrupting tool results required for legitimate tasks", so the default is
 *    to leave results alone and let the user opt in.
 *
 * Every rule is anchored on a distinctive prefix or an explicit assignment.
 * There is no generic "looks like entropy" rule: on source code that produces
 * constant false positives, and a redactor that cries wolf gets turned off.
 */

export interface SecretSpan {
  /** Index of the first character of the secret within the input. */
  start: number
  /** Index just past the last character. */
  end: number
  /** Which rule matched, for audit records. */
  rule: string
}

interface Rule {
  name: string
  pattern: RegExp
  /**
   * Which capture group holds the secret itself. 0 means the whole match.
   * Using a group lets a rule match `AWS_SECRET=xyz` but redact only `xyz`,
   * which keeps the surrounding text readable.
   */
  group: number
}

/**
 * Ordered, most specific first. Each pattern carries the global flag so
 * `findSecrets` can scan for every occurrence.
 */
const RULES: readonly Rule[] = [
  // Anthropic
  { name: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, group: 0 },
  // OpenAI-style
  { name: 'openai-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, group: 0 },
  // GitHub
  { name: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}/g, group: 0 },
  { name: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{50,}/g, group: 0 },
  // Cloud providers
  { name: 'aws-access-key-id', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, group: 0 },
  { name: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, group: 0 },
  // Messaging / CI
  { name: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, group: 0 },
  { name: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/g, group: 0 },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, group: 0 },
  // Structured credentials
  { name: 'private-key-block', pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g, group: 0 },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, group: 0 },
  // Credentials embedded in a URL: redact only the password.
  { name: 'url-password', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s/@]{3,})@/gi, group: 1 },
  // Authorization headers
  { name: 'bearer-token', pattern: /\b[Bb]earer\s+([A-Za-z0-9._~+/-]{20,}=*)/g, group: 1 },
  // Explicit assignment to a secret-sounding name. Requires quotes or a
  // non-trivial value so `API_KEY=` or `token: null` do not match.
  {
    name: 'assigned-secret',
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)\b\s*[:=]\s*["']?([A-Za-z0-9_\-./+=]{12,})["']?/gi,
    group: 1,
  },
]

/** Values that look like secrets but are placeholders, not credentials. */
const PLACEHOLDERS = new Set([
  'your_api_key_here',
  'xxxxxxxxxxxxxxxx',
  'changeme',
  'placeholder',
  'redacted',
  'example',
  'password',
  'notasecret',
])

function isPlaceholder(value: string): boolean {
  const v = value.toLowerCase()
  if (PLACEHOLDERS.has(v)) return true
  // All one repeated character, e.g. "****************" or "aaaaaaaaaaaa".
  if (/^(.)\1{7,}$/.test(value)) return true
  // Obvious template syntax: ${VAR}, {{var}}, <your-key>.
  if (/^[$<{]/.test(value)) return true
  return false
}

/**
 * Find every secret-shaped span in `text`, sorted by position and with
 * overlaps merged (the earlier, longer match wins).
 */
export function findSecrets(text: string): SecretSpan[] {
  const found: SecretSpan[] = []

  for (const rule of RULES) {
    // Each rule's RegExp is module-level and stateful because of /g; reset it
    // so concurrent calls cannot resume from a previous lastIndex.
    rule.pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.pattern.exec(text)) !== null) {
      // Guard against a zero-length match looping forever.
      if (match[0].length === 0) {
        rule.pattern.lastIndex += 1
        continue
      }
      const captured = rule.group === 0 ? match[0] : match[rule.group]
      if (captured === undefined || captured.length === 0) continue
      if (isPlaceholder(captured)) continue

      const offsetInMatch = rule.group === 0 ? 0 : match[0].indexOf(captured)
      if (offsetInMatch < 0) continue

      found.push({
        start: match.index + offsetInMatch,
        end: match.index + offsetInMatch + captured.length,
        rule: rule.name,
      })
    }
  }

  return mergeSpans(found)
}

/** Sort by start, then drop any span contained in or overlapping an earlier one. */
function mergeSpans(spans: SecretSpan[]): SecretSpan[] {
  if (spans.length <= 1) return spans
  const sorted = [...spans].sort((a, b) => (a.start - b.start) || (b.end - a.end))
  const out: SecretSpan[] = []
  for (const span of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && span.start < last.end) {
      // Overlapping: extend the existing span rather than emitting a second one.
      if (span.end > last.end) last.end = span.end
      continue
    }
    out.push({ ...span })
  }
  return out
}

export interface RedactionResult {
  text: string
  /** One entry per secret removed, for the Guardian audit record. */
  spans: SecretSpan[]
}

/**
 * Replace each detected secret with a marker that names the rule and preserves
 * nothing of the original value.
 *
 * The marker keeps the surrounding text structurally intact — a redacted JSON
 * string is still a JSON string — which is what keeps a redacted tool result
 * usable rather than merely safe.
 */
export function redact(text: string, marker = (rule: string) => `«redacted:${rule}»`): RedactionResult {
  const spans = findSecrets(text)
  if (spans.length === 0) return { text, spans }

  let out = ''
  let cursor = 0
  for (const span of spans) {
    out += text.slice(cursor, span.start)
    out += marker(span.rule)
    cursor = span.end
  }
  out += text.slice(cursor)

  return { text: out, spans }
}

/** True when `text` contains at least one secret-shaped value. */
export function hasSecret(text: string): boolean {
  return findSecrets(text).length > 0
}

/**
 * Redact every string in a JSON-ish value, in place on a copy.
 * Used for graph node payloads, which are structured rather than flat text.
 */
export function redactDeep<T>(value: T): { value: T; count: number } {
  let count = 0

  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const result = redact(v)
      count += result.spans.length
      return result.text
    }
    if (Array.isArray(v)) return v.map(walk)
    if (typeof v === 'object' && v !== null) {
      const out: Record<string, unknown> = {}
      for (const [k, item] of Object.entries(v)) out[k] = walk(item)
      return out
    }
    return v
  }

  return { value: walk(value) as T, count }
}
