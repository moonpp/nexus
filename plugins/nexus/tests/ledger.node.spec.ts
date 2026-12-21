/**
 * The model availability ledger.
 *
 * Added after the routing fix introduced a misclassification of its own: a
 * safety-classifier fallback looks like a divergence, and the first version of
 * the ledger would have set aside a perfectly healthy model because one prompt
 * mentioned something a classifier cares about.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isSafetyFallback, safetyFallbackTargets } from '../src/kernel/models.ts'
import {
  DIVERGENCE_TOLERANCE,
  createState,
  noteModelAnswered,
  noteModelDiverged,
  noteModelRejected,
  noteModelRequested,
  noteModelSeen,
  noteSafetyFallback,
  unavailableModels,
  type NexusState,
} from '../src/kernel/state.ts'

const NOW = 1_700_000_000_000
const HAIKU = 'claude-haiku-5-5'
const OPUS_5 = 'claude-opus-5'
const OPUS_48 = 'claude-opus-4-8'

function fresh(): NexusState {
  return createState()
}

// --- Safety fallbacks are recognised ------------------------------------

test('the documented safety fallbacks are recognised', () => {
  // From the model configuration page's classifier table.
  assert.equal(isSafetyFallback('claude-opus-5', 'claude-opus-4-8'), true, 'Opus 5 -> Opus 4.8, cyber')
  assert.equal(isSafetyFallback('claude-opus-5-5', 'claude-opus-5'), true, 'Opus 5.5 -> Opus 5, bio')
  assert.equal(isSafetyFallback('claude-opus-5-5', 'claude-opus-4-8'), true, 'Opus 5.5 -> Opus 4.8, cyber')
  assert.equal(isSafetyFallback('claude-sonnet-5-5', 'claude-sonnet-5'), true, 'Sonnet 5.5 -> Sonnet 5, cyber')
  assert.equal(isSafetyFallback('claude-fable-5-1', 'claude-opus-5'), true)
  assert.equal(isSafetyFallback('claude-fable-5', 'claude-opus-4-8'), true)
})

test('Haiku has no classifier fallback, so an Opus answer is not excused', () => {
  // This is the discrimination that matters: the real bug asked for Haiku and
  // got Opus 4.8, which is NOT a safety fallback of Haiku.
  assert.equal(isSafetyFallback(HAIKU, OPUS_48), false)
  assert.equal(isSafetyFallback(HAIKU, OPUS_5), false)
  assert.deepEqual(safetyFallbackTargets(HAIKU), [])
})

test('a fallback pair is directional, not symmetric', () => {
  assert.equal(isSafetyFallback('claude-opus-5', 'claude-opus-4-8'), true)
  assert.equal(isSafetyFallback('claude-opus-4-8', 'claude-opus-5'), false, 'the reverse is not documented')
})

test('a model answering itself is never a fallback', () => {
  for (const id of [HAIKU, OPUS_5, 'claude-sonnet-5-5']) {
    assert.equal(isSafetyFallback(id, id), false)
  }
})

test('a dated or 1M-suffixed id is matched on its family and version', () => {
  assert.equal(isSafetyFallback('claude-opus-5-20260101', 'claude-opus-4-8'), true)
  assert.equal(isSafetyFallback('claude-opus-5[1m]', 'claude-opus-4-8'), true)
  assert.equal(isSafetyFallback('CLAUDE-OPUS-5', 'Claude-Opus-4-8'), true, 'case does not matter')
})

test('an undocumented pair is not excused', () => {
  assert.equal(isSafetyFallback('claude-sonnet-5-5', 'claude-haiku-5-5'), false)
  assert.equal(isSafetyFallback('claude-opus-5', 'claude-sonnet-5-5'), false)
  assert.equal(isSafetyFallback('some-model', 'another-model'), false)
})

// --- A safety fallback never sets a model aside -------------------------

test('a safety fallback does not make a model unavailable', () => {
  const s = fresh()
  noteModelRequested(OPUS_5, NOW, s)
  noteSafetyFallback(OPUS_5, OPUS_48, NOW, s)

  assert.equal(unavailableModels(s).has(OPUS_5), false, 'the model is healthy; the content was flagged')
  const obs = s.router.models.get(OPUS_5)
  assert.equal(obs?.safetyFallbacks, 1)
  assert.equal(obs?.diverged, 0, 'a safety fallback is not counted as a divergence')
  assert.match(obs?.note ?? '', /the model itself is fine/)
})

test('repeated safety fallbacks still never set a model aside', () => {
  const s = fresh()
  for (let i = 0; i < 10; i += 1) noteSafetyFallback(OPUS_5, OPUS_48, NOW + i, s)
  assert.equal(unavailableModels(s).has(OPUS_5), false)
  assert.equal(s.router.models.get(OPUS_5)?.safetyFallbacks, 10)
})

// --- Hard rejection is acted on immediately -----------------------------

test('a hard rejection sets the model aside at once', () => {
  const s = fresh()
  noteModelRequested(HAIKU, NOW, s)
  noteModelRejected(HAIKU, 'reported no usage', NOW, s)

  assert.equal(unavailableModels(s).has(HAIKU), true)
  assert.match(s.router.models.get(HAIKU)?.note ?? '', /no usage/)
})

// --- An ambiguous divergence is tolerated once --------------------------

test('one divergence does not set a model aside', () => {
  const s = fresh()
  const first = noteModelDiverged(HAIKU, OPUS_48, NOW, s)

  assert.equal(first.setAside, false, 'could have been a transient overload')
  assert.equal(first.count, 1)
  assert.equal(unavailableModels(s).has(HAIKU), false)
  assert.match(s.router.models.get(HAIKU)?.note ?? '', /still in use/)
})

test('divergence at the tolerance sets the model aside', () => {
  const s = fresh()
  let verdict = { setAside: false, count: 0 }
  for (let i = 0; i < DIVERGENCE_TOLERANCE; i += 1) {
    verdict = noteModelDiverged(HAIKU, OPUS_48, NOW + i, s)
  }
  assert.equal(verdict.setAside, true)
  assert.equal(unavailableModels(s).has(HAIKU), true)
  assert.match(s.router.models.get(HAIKU)?.note ?? '', /something else answered/)
})

test('the tolerance is more than one, so a single blip is forgiven', () => {
  assert.ok(DIVERGENCE_TOLERANCE >= 2)
})

// --- Success clears doubt ------------------------------------------------

test('a model that answers has its divergence count cleared', () => {
  const s = fresh()
  noteModelDiverged(HAIKU, OPUS_48, NOW, s)
  assert.equal(s.router.models.get(HAIKU)?.diverged, 1)

  noteModelAnswered(HAIKU, NOW + 1, s)

  assert.equal(s.router.models.get(HAIKU)?.diverged, 0, 'a working model is working')
  assert.equal(s.router.models.get(HAIKU)?.note, null)
  assert.equal(unavailableModels(s).has(HAIKU), false)
})

test('a model set aside is restored if it later answers', () => {
  const s = fresh()
  noteModelRejected(HAIKU, 'no usage', NOW, s)
  assert.equal(unavailableModels(s).has(HAIKU), true)

  noteModelAnswered(HAIKU, NOW + 1, s)
  assert.equal(unavailableModels(s).has(HAIKU), false, 'evidence of success outranks earlier doubt')
})

test('a divergence partway to the tolerance is reset by a success', () => {
  const s = fresh()
  noteModelDiverged(HAIKU, OPUS_48, NOW, s)
  noteModelAnswered(HAIKU, NOW + 1, s)
  // The next divergence starts from one again, not from two.
  const verdict = noteModelDiverged(HAIKU, OPUS_48, NOW + 2, s)
  assert.equal(verdict.setAside, false)
  assert.equal(verdict.count, 1)
})

// --- Bookkeeping ---------------------------------------------------------

test('noteModelSeen registers a model without crediting it anything', () => {
  const s = fresh()
  noteModelSeen(OPUS_5, NOW, s)
  const obs = s.router.models.get(OPUS_5)
  assert.ok(obs)
  assert.equal(obs.requested, 0)
  assert.equal(obs.answered, 0)
  assert.equal(obs.unavailable, false)
})

test('requests and answers are counted separately', () => {
  const s = fresh()
  noteModelRequested(HAIKU, NOW, s)
  noteModelRequested(HAIKU, NOW + 1, s)
  noteModelAnswered(HAIKU, NOW + 2, s)
  const obs = s.router.models.get(HAIKU)
  assert.equal(obs?.requested, 2)
  assert.equal(obs?.answered, 1)
})

test('unavailableModels lists only the models set aside', () => {
  const s = fresh()
  noteModelAnswered(HAIKU, NOW, s)
  noteModelRejected(OPUS_48, 'no usage', NOW, s)
  noteSafetyFallback(OPUS_5, OPUS_48, NOW, s)

  const aside = unavailableModels(s)
  assert.equal(aside.has(OPUS_48), true)
  assert.equal(aside.has(HAIKU), false)
  assert.equal(aside.has(OPUS_5), false, 'a safety fallback is not unavailability')
})
