/**
 * Module 1 — Prompt Architect.
 *
 * Deterministic prompt cleanup. No model call is made for the corrections
 * below: they are rule-based, reversible and cheap, which is what the brief
 * asks for ("avoid additional model calls when deterministic corrections are
 * sufficient").
 *
 * The hard rule is that nothing inside a protected region is ever touched:
 * fenced code blocks, inline code, file paths, URLs, quoted literals, version
 * numbers and anything that looks like an identifier. Protected regions are
 * masked out in a SINGLE pass before any rule runs and restored afterwards, so
 * a rule physically cannot reach them.
 *
 * Masking is one pass on purpose. Masking pattern-by-pattern would let a later
 * pattern match the digits inside a placeholder another pattern had just
 * inserted, which corrupts the restore step.
 */

/** A single change the Architect made, for the review display. */
export interface Correction {
  rule: string
  before: string
  after: string
}

/** A structural observation. Reported, never auto-applied. */
export interface StructureHint {
  kind: 'wall-of-text' | 'many-requests' | 'no-terminator' | 'vague-reference'
  message: string
}

export interface ArchitectResult {
  /** The prompt to submit. Identical to the input when nothing applied. */
  text: string
  /** True when `text` differs from the input. */
  changed: boolean
  corrections: Correction[]
  /** Structural observations for the user; never applied automatically. */
  hints: StructureHint[]
  /** Why the Architect declined to act, when it did. */
  skipped?: string
}

/*
 * Placeholders are built from Unicode private-use characters only. They
 * contain no ASCII digits or letters, so no correction rule and no protection
 * pattern can match inside one.
 */
const OPEN = ''
const CLOSE = ''
/** Digit d is encoded as U+E010+d. */
const DIGIT_BASE = 0xe010

function encodeIndex(index: number): string {
  let out = ''
  for (const ch of String(index)) out += String.fromCharCode(DIGIT_BASE + Number(ch))
  return out
}

function decodeIndex(encoded: string): number {
  let out = ''
  for (const ch of encoded) out += String(ch.charCodeAt(0) - DIGIT_BASE)
  return Number(out)
}

/**
 * Regions whose contents must survive untouched. Order matters: the
 * alternation is tried left to right, so the greediest, most specific
 * constructs come first.
 */
const PROTECTED_SOURCES: readonly string[] = [
  '```[\\s\\S]*?```', // fenced code block
  '~~~[\\s\\S]*?~~~', // alternative fence
  '`[^`\\n]+`', // inline code
  '<[^>\\s]+>', // angle-bracket placeholder or tag
  '[a-zA-Z][a-zA-Z0-9+.-]*://\\S+', // URL
  '\\b[\\w.-]+@[\\w.-]+\\.\\w{2,}\\b', // email
  '(?<=^|[\\s(\\[])(?:[A-Za-z]:)?[\\w.-]*[/\\\\][\\w./\\\\-]+', // path
  '\\b[\\w-]+\\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|rb|sh|ps1|yml|yaml|toml|css|html|sql|txt)\\b', // filename
  '"[^"\\n]*"', // double-quoted literal
  "'[^'\\n]*'", // single-quoted literal
  '\\b[A-Z][A-Z0-9_]{2,}\\b', // CONSTANT_CASE
  '\\b\\w+(?:[_-]\\w+)+\\b', // snake_case / kebab-case
  '\\b[a-z]+(?:[A-Z][a-z0-9]*)+\\b', // camelCase
  '\\bv?\\d+(?:\\.\\d+)+\\b', // version
  '\\b\\d+\\b', // bare number
]

/** One combined pattern, applied once. */
const PROTECTED = new RegExp(PROTECTED_SOURCES.join('|'), 'g')

interface Masked {
  text: string
  vault: string[]
}

/** Replace every protected region with an opaque placeholder, in one pass. */
function mask(input: string): Masked {
  const vault: string[] = []
  PROTECTED.lastIndex = 0
  const text = input.replace(PROTECTED, (match) => {
    const index = vault.push(match) - 1
    return `${OPEN}${encodeIndex(index)}${CLOSE}`
  })
  return { text, vault }
}

const PLACEHOLDER = new RegExp(`${OPEN}([\\uE010-\\uE019]+)${CLOSE}`, 'g')

/** Put the protected regions back. */
function unmask({ text, vault }: Masked): string {
  PLACEHOLDER.lastIndex = 0
  return text.replace(PLACEHOLDER, (_whole, digits: string) => vault[decodeIndex(digits)] ?? '')
}

/** Common misspellings. Keys are lowercase; replacement preserves capitalisation. */
const SPELLING: ReadonlyMap<string, string> = new Map([
  ['teh', 'the'],
  ['adn', 'and'],
  ['recieve', 'receive'],
  ['seperate', 'separate'],
  ['occured', 'occurred'],
  ['accross', 'across'],
  ['acheive', 'achieve'],
  ['neccessary', 'necessary'],
  ['definately', 'definitely'],
  ['existance', 'existence'],
  ['dependancy', 'dependency'],
  ['paramter', 'parameter'],
  ['paramters', 'parameters'],
  ['funtion', 'function'],
  ['fucntion', 'function'],
  ['retrun', 'return'],
  ['lenght', 'length'],
  ['widht', 'width'],
  ['heigth', 'height'],
  ['succesful', 'successful'],
  ['succesfully', 'successfully'],
  ['compatability', 'compatibility'],
  ['instaed', 'instead'],
  ['implment', 'implement'],
  ['imlement', 'implement'],
  ['enviroment', 'environment'],
  ['envrionment', 'environment'],
  ['chekc', 'check'],
  ['pelase', 'please'],
  ['plase', 'please'],
  ['taht', 'that'],
  ['wiht', 'with'],
  ['thsi', 'this'],
  ['waht', 'what'],
  ['dont', "don't"],
  ['doesnt', "doesn't"],
  ['wont', "won't"],
  ['cant', "can't"],
  ['isnt', "isn't"],
  ['wasnt', "wasn't"],
  ['couldnt', "couldn't"],
  ['shouldnt', "shouldn't"],
  ['wouldnt', "wouldn't"],
  ['didnt', "didn't"],
  ['havent', "haven't"],
  ['hasnt', "hasn't"],
])

/** Apply the same capitalisation the original word had. */
function matchCase(original: string, replacement: string): string {
  if (original === original.toUpperCase() && original.length > 1) return replacement.toUpperCase()
  const first = original[0]
  if (first !== undefined && first === first.toUpperCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1)
  }
  return replacement
}

type Record_ = (rule: string, before: string, after: string) => void
type Rule = (text: string, record: Record_) => string

const fixSpelling: Rule = (text, record) =>
  text.replace(/[A-Za-z']+/g, (word) => {
    const fix = SPELLING.get(word.toLowerCase())
    if (fix === undefined) return word
    const next = matchCase(word, fix)
    if (next === word) return word
    record('spelling', word, next)
    return next
  })

const collapseWhitespace: Rule = (text, record) => {
  // Collapse interior runs of spaces and tabs line by line, so that a line's
  // *leading* indentation is preserved. A single global `[ \t]{2,}` would eat
  // the indentation of continuation lines, which carries meaning in a prompt
  // that lays out steps or pastes an indented snippet.
  const next = text
    .split('\n')
    .map((line) => {
      const indent = /^[ \t]*/.exec(line)?.[0] ?? ''
      const body = line.slice(indent.length).replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/, '')
      return indent + body
    })
    .join('\n')
  if (next !== text) record('whitespace', 'repeated spaces', 'single space')
  return next
}

const fixSentenceSpacing: Rule = (text, record) => {
  let changes = 0
  const next = text.replace(/([.!?])([A-Za-z])/g, (whole, punct: string, letter: string) => {
    // A lowercase letter straight after a period is usually an abbreviation
    // or a decimal remnant, not a sentence boundary.
    if (/^[a-z]$/.test(letter)) return whole
    changes += 1
    return `${punct} ${letter}`
  })
  if (changes > 0) record('punctuation-spacing', 'missing space after punctuation', `${changes} fixed`)
  return next
}

const fixCommaSpacing: Rule = (text, record) => {
  let changes = 0
  const next = text.replace(/([,;:])([A-Za-z])/g, (_whole, punct: string, letter: string) => {
    changes += 1
    return `${punct} ${letter}`
  })
  if (changes > 0) record('comma-spacing', 'missing space after comma', `${changes} fixed`)
  return next
}

const fixRepeatedWords: Rule = (text, record) =>
  text.replace(/\b([A-Za-z']+)(\s+)\1\b/gi, (whole, word: string) => {
    // "had had" and "that that" are legitimate English.
    if (/^(?:had|that)$/i.test(word)) return whole
    record('repeated-word', whole.trim(), word)
    return word
  })

const capitaliseSentences: Rule = (text, record) => {
  let changes = 0
  const up = (lead: string, letter: string): string => {
    changes += 1
    return `${lead}${letter.toUpperCase()}`
  }

  // A sentence starts in exactly three places. A bare single newline is NOT
  // one of them: a wrapped or indented continuation line is mid-sentence, and
  // capitalising it corrupts the prompt rather than tidying it.
  let next = text
    // 1. The beginning of the prompt.
    .replace(/^([ \t]*)([a-z])/, (_w, lead: string, letter: string) => up(lead, letter))
    // 2. After terminal punctuation, optionally through a closing quote.
    .replace(/([.!?]["')\]]?\s+)([a-z])/g, (_w, lead: string, letter: string) => up(lead, letter))
  // 3. After a paragraph break (a blank line).
  next = next.replace(/(\n[ \t]*\n[ \t]*)([a-z])/g, (_w, lead: string, letter: string) => up(lead, letter))

  if (changes > 0) record('capitalisation', 'lowercase sentence start', `${changes} capitalised`)
  return next
}

const ORDERED_RULES: readonly Rule[] = [
  fixSpelling,
  collapseWhitespace,
  fixCommaSpacing,
  fixSentenceSpacing,
  fixRepeatedWords,
  capitaliseSentences,
]

export interface ArchitectOptions {
  /** Prompts at or under this length are left alone. */
  minLength: number
}

/**
 * Clean up a prompt deterministically.
 *
 * Returns the original text unchanged, with `skipped` set, when the prompt is
 * too short, is a slash command or shell escape, or is predominantly code.
 */
export function architectPrompt(input: string, options: ArchitectOptions): ArchitectResult {
  const trimmed = input.trim()

  const bail = (skipped: string): ArchitectResult => ({
    text: input,
    changed: false,
    corrections: [],
    hints: [],
    skipped,
  })

  if (trimmed.length === 0) return bail('empty')
  if (trimmed.startsWith('/')) return bail('slash-command')
  if (trimmed.startsWith('!')) return bail('shell-escape')
  if (trimmed.startsWith('@')) return bail('file-mention')
  if (trimmed.length <= options.minLength) return bail('too-short')
  if (isMostlyCode(trimmed)) return bail('mostly-code')

  const corrections: Correction[] = []
  const record: Record_ = (rule, before, after) => {
    corrections.push({ rule, before, after })
  }

  const masked = mask(input)
  let working = masked.text
  for (const rule of ORDERED_RULES) working = rule(working, record)

  const text = unmask({ text: working, vault: masked.vault })
  const hints = analyseStructure(input)

  // A rule may record a change that unmasking reverses; trust the final text.
  if (text === input) return { text: input, changed: false, corrections: [], hints }

  return { text, changed: true, corrections, hints }
}

/**
 * Structural observations about a prompt.
 *
 * These are reported, never applied. Reorganising a complex instruction needs
 * judgement a regular expression does not have, and silently restructuring a
 * request is exactly how intent gets lost. The brief asks the Architect to
 * "preserve original intent and exact technical constraints", so structure is
 * surfaced to the user rather than rewritten for them.
 */
export function analyseStructure(input: string): StructureHint[] {
  const hints: StructureHint[] = []
  const trimmed = input.trim()
  const withoutCode = trimmed.replace(/```[\s\S]*?```/g, ' ')

  const sentences = withoutCode.split(/[.!?]+\s/).filter((s) => s.trim().length > 0)
  const hasList = /^\s*(?:[-*+]|\d+[.)])\s/m.test(withoutCode)

  if (withoutCode.length > 400 && !hasList && !withoutCode.includes('\n\n')) {
    hints.push({
      kind: 'wall-of-text',
      message: 'Long single block with no list or paragraph breaks — a numbered list would make the steps unambiguous.',
    })
  }

  const imperatives = withoutCode.match(
    /\b(?:add|build|create|fix|refactor|remove|delete|rename|write|test|update|migrate|implement|document)\b/gi,
  )
  if (imperatives !== null && imperatives.length >= 5 && !hasList) {
    hints.push({
      kind: 'many-requests',
      message: `${imperatives.length} separate actions requested in prose — consider numbering them so none is missed.`,
    })
  }

  if (sentences.length > 2 && !/[.!?]\s*$/.test(withoutCode)) {
    hints.push({
      kind: 'no-terminator',
      message: 'The last sentence is unterminated — it may have been cut off.',
    })
  }

  if (/\b(?:it|that|this|them|those)\b/i.test(withoutCode.slice(0, 60)) && sentences.length <= 2) {
    hints.push({
      kind: 'vague-reference',
      message: 'Opens with a pronoun with no antecedent in the prompt — naming the file or symbol avoids a wrong guess.',
    })
  }

  return hints
}

/**
 * True when there is essentially no prose worth correcting: a bare code paste.
 *
 * Measured by how much prose is left once fences are removed, not by how much
 * of the prompt the fence occupies. A short question above a long code block
 * is a normal, correctable prompt — judging it by fence size alone would skip
 * exactly the prompts the Architect is most useful on.
 */
export function isMostlyCode(text: string): boolean {
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .trim()
  const proseWords = prose.split(/\s+/).filter((w) => w.length > 0)

  // A fenced prompt with no real question attached to it.
  if (/```|~~~/.test(text) && proseWords.length < 6) return true

  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length < 3) return false

  const codeish = lines.filter(
    (line) =>
      /[{};]\s*$/.test(line) ||
      /^\s{2,}\S/.test(line) ||
      /^\s*(?:import|export|function|const|let|var|class|def|return|if|for|while|#include|package)\b/.test(line),
  ).length

  return codeish / lines.length > 0.6
}

/** A compact one-line summary for the review display. */
export function summariseCorrections(corrections: readonly Correction[]): string {
  if (corrections.length === 0) return 'no changes'
  const counts = new Map<string, number>()
  for (const c of corrections) counts.set(c.rule, (counts.get(c.rule) ?? 0) + 1)
  return [...counts.entries()].map(([rule, n]) => (n === 1 ? rule : `${rule} x${n}`)).join(', ')
}
