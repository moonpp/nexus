/**
 * Prompt Architect tests, run by Node's own test runner.
 *
 * These exercise the pure core, so they execute on this machine today without
 * a mods-capable Claude Code. See docs/VERIFICATION.md for what this proves
 * and what it does not.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  analyseStructure,
  architectPrompt,
  isMostlyCode,
  summariseCorrections,
} from '../src/modules/prompt-architect.ts'

const OPTS = { minLength: 25 }

test('fixes misspellings in prose', () => {
  const result = architectPrompt('pelase chekc teh funtion and retrun the lenght of it', OPTS)
  assert.equal(result.changed, true)
  assert.match(result.text, /Please check the function/)
  assert.match(result.text, /return the length/)
})

test('expands missing apostrophes', () => {
  const result = architectPrompt('this dont work and it doesnt build either, cant figure out why', OPTS)
  assert.match(result.text, /don't work/)
  assert.match(result.text, /doesn't build/)
  assert.match(result.text, /can't figure/)
})

test('capitalises the first letter of the prompt', () => {
  const result = architectPrompt('refactor the authentication layer so it is easier to follow', OPTS)
  assert.ok(result.text.startsWith('Refactor'))
})

test('adds a missing space after sentence punctuation', () => {
  const result = architectPrompt('The build is broken.Fix it and then run the suite again.', OPTS)
  assert.match(result.text, /broken\. Fix/)
})

test('collapses repeated spaces but keeps newlines and indentation', () => {
  const input = 'Please    review this change\n    and tell me what you think about it'
  const result = architectPrompt(input, OPTS)
  assert.match(result.text, /Please review this change/)
  assert.match(result.text, /\n    and tell me/, 'leading indentation on a continuation line survives')
})

test('removes an accidentally repeated word', () => {
  const result = architectPrompt('I need to to understand why the request fails on startup', OPTS)
  assert.match(result.text, /need to understand/)
  assert.doesNotMatch(result.text, /to to/)
})

test('keeps "had had", which is legitimate English', () => {
  const result = architectPrompt('The cache had had stale entries since the last deployment ran', OPTS)
  assert.match(result.text, /had had/)
})

// --- Preservation: the guarantees that matter most -------------------------

test('never alters a fenced code block', () => {
  const code = '```ts\nconst teh = 1; // dont touch adn keep    spacing\n```'
  const input = `pelase explain this adn tell me whats wrong\n\n${code}`
  const result = architectPrompt(input, OPTS)
  assert.ok(result.text.includes(code), 'the fenced block is byte-identical')
  assert.match(result.text, /Please explain this and/, 'prose outside the fence is still corrected')
})

test('never alters inline code', () => {
  const result = architectPrompt('pelase explain what `teh_value` and `dont()` actually do here', OPTS)
  assert.ok(result.text.includes('`teh_value`'))
  assert.ok(result.text.includes('`dont()`'))
  assert.match(result.text, /^Please explain/)
})

test('preserves filenames, paths and URLs exactly', () => {
  const input = 'chekc src/modules/teh-thing.ts and https://example.com/dont/change?a=1 pelase'
  const result = architectPrompt(input, OPTS)
  assert.ok(result.text.includes('src/modules/teh-thing.ts'), 'path untouched')
  assert.ok(result.text.includes('https://example.com/dont/change?a=1'), 'URL untouched')
  assert.match(result.text, /Check/)
  assert.match(result.text, /please/)
})

test('preserves identifiers, constants and version numbers', () => {
  const input = 'the getUserById helper and MAX_RETRY_COUNT broke in v2.1.270, pelase look'
  const result = architectPrompt(input, OPTS)
  assert.ok(result.text.includes('getUserById'))
  assert.ok(result.text.includes('MAX_RETRY_COUNT'))
  assert.ok(result.text.includes('v2.1.270'))
})

test('preserves quoted literals verbatim', () => {
  const input = 'The error message says "teh value is wrong" exactly, pelase keep it'
  const result = architectPrompt(input, OPTS)
  assert.ok(result.text.includes('"teh value is wrong"'), 'quoted literal is untouched')
})

test('a prompt with nothing to fix comes back byte-identical', () => {
  const input = 'Please review the authentication middleware and tell me whether the token refresh path is correct.'
  const result = architectPrompt(input, OPTS)
  assert.equal(result.changed, false)
  assert.equal(result.text, input)
})

// --- Declining to act ------------------------------------------------------

test('skips short prompts', () => {
  const result = architectPrompt('fix teh bug', OPTS)
  assert.equal(result.skipped, 'too-short')
  assert.equal(result.text, 'fix teh bug')
  assert.equal(result.changed, false)
})

test('skips slash commands and shell escapes', () => {
  assert.equal(architectPrompt('/nexus status and some more text here', OPTS).skipped, 'slash-command')
  assert.equal(architectPrompt('!git status --short --branch origin', OPTS).skipped, 'shell-escape')
})

test('skips a prompt that is mostly code', () => {
  const input = [
    'export function a() {',
    '  const x = 1;',
    '  return x;',
    '}',
    'export function b() {',
    '  return 2;',
    '}',
  ].join('\n')
  assert.equal(architectPrompt(input, OPTS).skipped, 'mostly-code')
})

test('skips an empty prompt', () => {
  assert.equal(architectPrompt('   \n  ', OPTS).skipped, 'empty')
})

test('isMostlyCode distinguishes prose from code', () => {
  assert.equal(isMostlyCode('Please explain how the router picks a model for each request.'), false)
  assert.equal(isMostlyCode('```\nconst a = 1\nconst b = 2\n```'), true)
})

// --- Structure hints -------------------------------------------------------

test('flags a wall of text without applying any change for it', () => {
  const long = `${'please update the handler and also check the tests and then verify the output is right '.repeat(6)}.`
  const hints = analyseStructure(long)
  assert.ok(
    hints.some((h) => h.kind === 'wall-of-text' || h.kind === 'many-requests'),
    'a long unstructured prompt produces a structural hint',
  )
})

test('flags many actions requested in prose', () => {
  const hints = analyseStructure(
    'Add the endpoint, fix the broken test, refactor the client, remove the dead config and document the change.',
  )
  assert.ok(hints.some((h) => h.kind === 'many-requests'))
})

test('a well-structured prompt produces no hints', () => {
  const hints = analyseStructure('Please add a retry to the upload path.')
  assert.deepEqual(hints, [])
})

test('summariseCorrections groups by rule', () => {
  assert.equal(summariseCorrections([]), 'no changes')
  assert.equal(
    summariseCorrections([
      { rule: 'spelling', before: 'teh', after: 'the' },
      { rule: 'spelling', before: 'adn', after: 'and' },
      { rule: 'capitalisation', before: 'a', after: 'A' },
    ]),
    'spelling x2, capitalisation',
  )
})

// --- Idempotence -----------------------------------------------------------

test('running the Architect twice changes nothing the second time', () => {
  const once = architectPrompt('pelase chekc teh funtion adn fix the lenght calculation', OPTS)
  const twice = architectPrompt(once.text, OPTS)
  assert.equal(twice.text, once.text, 'the corrected prompt is a fixed point')
})

test('no private-use placeholder characters leak into the output', () => {
  const input = 'pelase chekc src/a.ts and `teh` and "x" and MAX_N and getFoo in v1.2.3 adn report'
  const result = architectPrompt(input, OPTS)
  assert.doesNotMatch(result.text, /[-]/, 'masking placeholders are fully restored')
})
