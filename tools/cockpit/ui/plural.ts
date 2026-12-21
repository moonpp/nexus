/**
 * Counted nouns, written out.
 *
 * `18 session(s)` and `1 turns` are small things, but they are the difference
 * between software someone finished and software someone generated — and the
 * audit found both on screen at once. One helper, used everywhere a number
 * meets a noun, so neither can come back.
 */

/** `3 turns`, `1 turn`, `0 turns` — the count and its noun, agreeing. */
export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : plural}`
}

/** Just the noun, for a figure displayed separately from its label. */
export function noun(n: number, singular: string, plural = `${singular}s`): string {
  return n === 1 ? singular : plural
}
