/**
 * Model Router tests.
 *
 * The brief requires routing to be tested "against at least 30 representative
 * prompts". The corpus below has 36 and is the router's specification: when the
 * classifier and the corpus disagree, the classifier is what gets changed.
 *
 * Expectations are written as the tier a careful engineer would pick, not as
 * whatever the current code happens to emit.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  assess,
  explainDecision,
  isResolvedModelId,
  modelTier,
  route,
  tierRank,
  type RouteInput,
  type RouterConfig,
  type RouterMode,
  type Tier,
} from '../src/modules/router.ts'

const CONFIG: RouterConfig = {
  mode: 'balanced',
  // Resolved model ids, not aliases. turn.step rejects an alias, which is what
  // broke the first real interactive test; see the regression block below.
  lightModel: 'claude-haiku-5-5',
  balancedModel: 'claude-sonnet-5-5',
  advancedModel: 'claude-opus-5-5',
  neverDowngradeBelowSession: false,
  minStepsBetweenSwitches: 2,
}

/** A first request of a turn on Sonnet, with nothing else in play. */
function input(text: string, over: Partial<RouteInput> = {}): RouteInput {
  return {
    text,
    requestedModel: 'claude-sonnet-5',
    sessionModel: 'claude-sonnet-5',
    stepIndex: 0,
    lastSwitch: null,
    lastTier: null,
    rateLimitPressure: 0,
    isSubagent: false,
    forcedTier: null,
    unavailableModels: new Set<string>(),
    turnId: 'T',
    turnModel: null,
    config: CONFIG,
    ...over,
  }
}

/** The tier a decision lands on, whether it switched or kept. */
function landedTier(text: string, over: Partial<RouteInput> = {}): Tier | 'unknown' {
  const decision = route(input(text, over))
  return decision.action === 'switch' ? decision.tier : modelTier(over.requestedModel ?? 'claude-sonnet-5')
}

// --- The corpus -----------------------------------------------------------

interface Case {
  prompt: string
  expect: Tier
  why: string
}

const CORPUS: readonly Case[] = [
  // --- Light: definitions, lookups, mechanical edits (12) ---
  { prompt: 'What is a closure in JavaScript?', expect: 'light', why: 'plain definition' },
  { prompt: 'Explain how the retry helper works', expect: 'light', why: 'read and summarise' },
  { prompt: 'Fix the typo in the README heading', expect: 'light', why: 'mechanical edit' },
  { prompt: 'Rename the getUser helper to fetchUser', expect: 'light', why: 'mechanical rename' },
  { prompt: 'Add a comment explaining this loop', expect: 'light', why: 'trivial edit' },
  { prompt: 'Is this function pure?', expect: 'light', why: 'closed yes/no question' },
  { prompt: 'List the files in the src directory', expect: 'light', why: 'directory listing' },
  { prompt: 'Run prettier over the whole project and fix the indentation', expect: 'light', why: 'formatting only' },
  { prompt: 'Bump the version to the next patch release', expect: 'light', why: 'metadata edit' },
  { prompt: 'What does this error message mean?', expect: 'light', why: 'definition lookup' },
  { prompt: 'Summarise what changed in the last commit', expect: 'light', why: 'summarisation' },
  { prompt: 'How many tests are in the suite?', expect: 'light', why: 'counting question' },

  // --- Balanced: ordinary coding, debugging, refactoring (12) ---
  { prompt: 'Add a retry with exponential backoff to the upload client', expect: 'balanced', why: 'normal feature work' },
  { prompt: 'This test is failing after my change, can you fix it', expect: 'balanced', why: 'ordinary debugging' },
  { prompt: 'Extract the parsing logic in report.ts into its own module', expect: 'balanced', why: 'local refactor' },
  { prompt: 'Write unit tests for the pagination helper', expect: 'balanced', why: 'routine test writing' },
  { prompt: 'Convert this callback-based function to async/await', expect: 'balanced', why: 'mechanical but non-trivial' },
  { prompt: 'The list renders out of order, please sort it by created date', expect: 'balanced', why: 'ordinary bug fix' },
  { prompt: 'Add an endpoint that returns the current user profile', expect: 'balanced', why: 'standard CRUD work' },
  { prompt: 'Update the client to handle a 429 response properly', expect: 'balanced', why: 'ordinary change' },
  { prompt: 'Split this component into a container and a presentational part', expect: 'balanced', why: 'local restructure' },
  { prompt: 'Add input validation to the signup form fields', expect: 'balanced', why: 'routine validation' },
  { prompt: 'Make the date formatting respect the user locale', expect: 'balanced', why: 'contained change' },
  { prompt: 'Add a log line to the auth handler so I can see the request id', expect: 'balanced', why: 'trivial edit, but auth is risky: floor holds it at balanced' },

  // --- Advanced: design, reasoning, diagnosis, high-risk (12) ---
  { prompt: 'Design a multi-tenant architecture for the billing service', expect: 'advanced', why: 'system design' },
  { prompt: 'Why does this test fail intermittently on CI but never locally?', expect: 'advanced', why: 'flaky-test diagnosis' },
  { prompt: 'There is a race condition somewhere in the queue consumer, find it', expect: 'advanced', why: 'concurrency reasoning' },
  { prompt: 'Profile the service and find the memory leak causing OOM in production', expect: 'advanced', why: 'performance plus production risk' },
  { prompt: 'Migrate the orders table to the new schema with no downtime', expect: 'advanced', why: 'irreversible data operation' },
  { prompt: 'Audit this module for SQL injection vulnerabilities', expect: 'advanced', why: 'security audit' },
  { prompt: 'Prove that this scheduling algorithm terminates and give its complexity', expect: 'advanced', why: 'formal reasoning' },
  { prompt: 'What are the trade-offs between optimistic and pessimistic locking here?', expect: 'advanced', why: 'explicit trade-off analysis' },
  { prompt: 'Refactor the entire codebase to replace the ORM across all modules', expect: 'advanced', why: 'wide-blast-radius refactor' },
  { prompt: 'Rotate the signing keys and re-encrypt the stored credentials', expect: 'advanced', why: 'secrets handling' },
  { prompt: 'Derive the numerical stability bound for this integration step', expect: 'advanced', why: 'scientific reasoning' },
  { prompt: 'Plan how we should shard the database and what the migration steps are', expect: 'advanced', why: 'planning plus migration risk' },
]

test(`the corpus covers at least 30 prompts (has ${CORPUS.length})`, () => {
  assert.ok(CORPUS.length >= 30, `expected >= 30 representative prompts, got ${CORPUS.length}`)
})

for (const { prompt, expect: want, why } of CORPUS) {
  test(`routes [${want}] ${prompt.slice(0, 58)}`, () => {
    const got = landedTier(prompt)
    assert.equal(got, want, `${why}\n  assessed: ${JSON.stringify(assess(prompt))}`)
  })
}

test('corpus tier distribution is balanced enough to be meaningful', () => {
  const counts = { light: 0, balanced: 0, advanced: 0 }
  for (const c of CORPUS) counts[c.expect] += 1
  for (const [tier, n] of Object.entries(counts)) {
    assert.ok(n >= 8, `only ${n} ${tier} cases; the corpus should exercise each tier`)
  }
})

// --- Safety policy --------------------------------------------------------

test('never downgrades a high-risk request to the light tier, in any mode', () => {
  const risky = [
    'Fix the typo in the password reset email template',
    'Rename the secret_key variable',
    'Format the migration file',
    'Add a comment to the payment handler',
  ]
  for (const mode of ['fast', 'balanced', 'quality'] as const) {
    for (const prompt of risky) {
      const decision = route(input(prompt, { config: { ...CONFIG, mode } }))
      const tier = decision.action === 'switch' ? decision.tier : 'balanced'
      assert.notEqual(tier, 'light', `[${mode}] "${prompt}" must not be routed to the light tier`)
      assert.equal(decision.assessment.risky, true, `"${prompt}" should be flagged risky`)
    }
  }
})

test('fast mode still sends genuinely advanced work to the advanced tier', () => {
  const decision = route(input('Design a multi-region failover architecture', { config: { ...CONFIG, mode: 'fast' } }))
  assert.equal(decision.action, 'switch')
  assert.equal(decision.tier, 'advanced')
})

test('fast mode prefers the light tier for ordinary work', () => {
  const decision = route(input('Write unit tests for the pagination helper', { config: { ...CONFIG, mode: 'fast' } }))
  assert.equal(decision.tier, 'light')
  assert.equal(decision.expectation, 'cheaper-tokens')
})

test('quality mode never routes below balanced', () => {
  for (const prompt of ['What is a closure?', 'Fix the typo in the README']) {
    const decision = route(input(prompt, { config: { ...CONFIG, mode: 'quality' } }))
    const tier = decision.action === 'switch' ? decision.tier : 'balanced'
    assert.ok(tierRank(tier as Tier) >= tierRank('balanced'), `quality mode kept ${prompt} at ${tier}`)
  }
})

test('manual mode records a decision but never changes the model', () => {
  const decision = route(input('Design a distributed consensus layer', { config: { ...CONFIG, mode: 'manual' } }))
  assert.equal(decision.action, 'keep')
  assert.equal(decision.model, null)
  assert.match(decision.reason, /Manual mode/)
  // The assessment is still produced, so the Intelligence panel can show it.
  assert.equal(decision.assessment.difficulty, 'advanced', 'the assessment still runs in manual mode')
})

test('a user pin overrides the assessment in both directions', () => {
  const up = route(input('Fix the typo in the README', { forcedTier: 'advanced' }))
  assert.equal(up.action, 'switch')
  assert.equal(up.model, 'claude-opus-5-5')
  assert.match(up.reason, /Pinned/)

  const down = route(input('Design a multi-tenant architecture', { forcedTier: 'light' }))
  assert.equal(down.action, 'switch')
  assert.equal(down.model, 'claude-haiku-5-5')
})

test('a pin that matches the current model is a no-op', () => {
  const decision = route(input('Anything at all here', { forcedTier: 'balanced' }))
  assert.equal(decision.action, 'keep')
})

// --- Stability ------------------------------------------------------------

test('only the first step of a turn is routed', () => {
  const decision = route(input('Design a multi-tenant architecture', { stepIndex: 3 }))
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /Continuation step/)
})

test('holds a tier after a recent switch to avoid flapping', () => {
  const decision = route(
    input('Design a multi-tenant architecture', {
      stepIndex: 1,
      lastSwitch: { turnId: 'T', stepIndex: 0 },
    }),
  )
  assert.equal(decision.action, 'keep')
  // stepIndex > 0 is caught first; assert the hysteresis path directly below.
  assert.ok(decision.reason.length > 0)
})

test('hysteresis blocks a switch inside the minimum step gap of one turn', () => {
  const decision = route(
    input('Design a multi-tenant architecture', {
      stepIndex: 0,
      turnId: 'T',
      lastSwitch: { turnId: 'T', stepIndex: 0 },
      config: { ...CONFIG, minStepsBetweenSwitches: 2 },
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /flapping/)
})

test('hysteresis does not leak across turns', () => {
  // An earlier version compared bare step indices, so a switch at step 0 of one
  // turn blocked step 0 of every later turn and the router went inert after the
  // first switch. Hysteresis is about one turn.
  const decision = route(
    input('Fix the typo in the README heading', {
      stepIndex: 0,
      turnId: 'T2',
      lastSwitch: { turnId: 'T1', stepIndex: 0 },
      config: { ...CONFIG, minStepsBetweenSwitches: 2 },
    }),
  )
  assert.equal(decision.action, 'switch', 'a new turn gets a fresh decision')
  assert.equal(decision.model, 'claude-haiku-5-5')
})

test('subagent requests are left to the spawn-time model choice', () => {
  const decision = route(input('Design a multi-tenant architecture', { isSubagent: true }))
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /Subagent/)
})

// --- Respecting the account ----------------------------------------------

test('does not escalate when a plan limit is nearly exhausted', () => {
  const decision = route(input('Design a multi-tenant architecture', { rateLimitPressure: 0.95 }))
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /plan limit is 95% used/)
})

test('still downgrades under plan pressure, because that relieves it', () => {
  const decision = route(input('Fix the typo in the README heading', { rateLimitPressure: 0.95 }))
  assert.equal(decision.action, 'switch')
  assert.equal(decision.tier, 'light')
})

test('neverDowngradeBelowSession makes the session model a hard floor', () => {
  const decision = route(
    input('Fix the typo in the README heading', {
      sessionModel: 'claude-opus-5',
      requestedModel: 'claude-opus-5',
      config: { ...CONFIG, neverDowngradeBelowSession: true },
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /downgrading below it is disabled/)
})

test('an unknown model family is never reassigned', () => {
  const decision = route(
    input('Fix the typo in the README heading', { requestedModel: 'some-other-model-v3' }),
  )
  assert.equal(decision.action, 'keep')
  assert.equal(decision.tier, 'unknown')
  assert.match(decision.reason, /outside the light\/balanced\/advanced ladder/)
})

test('a request with no signals at all defaults to the current model', () => {
  const decision = route(input('Have a look at the thing we discussed'))
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /No clear difficulty signals|already fits/)
})

// --- Reporting ------------------------------------------------------------

test('modelTier maps real identifier shapes, including dated ids', () => {
  assert.equal(modelTier('claude-haiku-4-5-20251001'), 'light')
  assert.equal(modelTier('claude-sonnet-5'), 'balanced')
  assert.equal(modelTier('claude-opus-5'), 'advanced')
  assert.equal(modelTier('haiku'), 'light')
  assert.equal(modelTier('opus'), 'advanced')
  assert.equal(modelTier('claude-fable-5-1'), 'unknown', 'fable is a separate family, not a rung on this ladder')
  assert.equal(modelTier('gpt-4'), 'unknown')
})

test('every decision carries a readable explanation', () => {
  for (const { prompt } of CORPUS) {
    const decision = route(input(prompt))
    assert.ok(decision.reason.length > 10, `no reason for "${prompt}"`)
    assert.ok(explainDecision(decision).length > 10)
  }
})

test('expectation is token-shaped and never monetary', () => {
  const down = route(input('Fix the typo in the README heading'))
  assert.equal(down.expectation, 'cheaper-tokens')
  const up = route(input('Design a multi-tenant architecture for billing'))
  assert.equal(up.expectation, 'costlier-tokens')
  const keptSame = route(input('Add a retry to the upload client'))
  assert.equal(keptSame.expectation, 'no-change')
})

test('assess is deterministic across repeated calls', () => {
  // Guards against a stateful /g regex leaking lastIndex between calls.
  for (const { prompt } of CORPUS) {
    const a = assess(prompt)
    const b = assess(prompt)
    assert.deepEqual(a, b, `assess("${prompt}") is not deterministic`)
  }
})

test('mode is exhaustively handled', () => {
  const modes: RouterMode[] = ['fast', 'balanced', 'quality', 'manual']
  for (const mode of modes) {
    const decision = route(input('Add a retry to the upload client', { config: { ...CONFIG, mode } }))
    assert.ok(decision.reason.length > 0, `mode ${mode} produced no decision`)
  }
})

// --- Regression: the alias bug found in the first interactive session -----
//
// On 2026-10-09 NEXUS routed a simple prompt to the light tier, configured as
// the alias `haiku`. The engine answered
//
//     [claude-code:unrecognized_model] {"model":"haiku","query_source":"sdk"}
//
// failed the step, and retried at the next index on a fallback model
// (claude-opus-5 -> claude-opus-4-8). Reproduced with a probe mod and
// confirmed against the full id, which executed normally. These tests pin the
// fix so the bug class cannot return.

test('isResolvedModelId rejects every documented alias', () => {
  for (const alias of ['default', 'best', 'fable', 'sonnet', 'opus', 'haiku', 'opusplan']) {
    assert.equal(isResolvedModelId(alias), false, `${alias} is an alias, not an id`)
    assert.equal(isResolvedModelId(alias.toUpperCase()), false, 'case does not make it an id')
  }
})

test('isResolvedModelId rejects an alias carrying a context suffix', () => {
  // `sonnet[1m]` is an alias form; `claude-sonnet-5-5[1m]` is an id form.
  assert.equal(isResolvedModelId('sonnet[1m]'), false)
  assert.equal(isResolvedModelId('opus[1m]'), false)
  assert.equal(isResolvedModelId('claude-sonnet-5-5[1m]'), true)
})

test('isResolvedModelId accepts the ids this environment actually resolved', () => {
  // Observed on 2.1.295 by running `claude -p --model <alias> --output-format json`
  // and reading `modelUsage[].canonicalModel`.
  for (const id of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8']) {
    assert.equal(isResolvedModelId(id), true, id)
  }
  // Dated and provider-prefixed forms are ids too.
  assert.equal(isResolvedModelId('claude-haiku-4-5-20251001'), true)
  assert.equal(isResolvedModelId('us.anthropic.claude-sonnet-4-5-v1:0'), true)
})

test('isResolvedModelId rejects nonsense rather than passing it through', () => {
  assert.equal(isResolvedModelId(''), false)
  assert.equal(isResolvedModelId('   '), false)
  assert.equal(isResolvedModelId('claude'), false, 'no version')
  assert.equal(isResolvedModelId('somemodel'), false)
})

test('the router refuses to request an alias, and says why', () => {
  const decision = route(
    input('Fix the typo in the README heading', {
      config: { ...CONFIG, lightModel: 'haiku' },
    }),
  )
  assert.equal(decision.action, 'keep', 'better to do nothing than to fail the step')
  assert.match(decision.reason, /is a model alias/)
  assert.match(decision.reason, /resolved id/)
  assert.match(decision.reason, /nexus models/)
})

test('a pinned tier cannot force an alias through either', () => {
  const decision = route(
    input('anything at all here', {
      forcedTier: 'light',
      config: { ...CONFIG, lightModel: 'haiku' },
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /alias/)
})

test('a model that failed earlier is not requested again', () => {
  const decision = route(
    input('Fix the typo in the README heading', {
      unavailableModels: new Set(['claude-haiku-5-5']),
    }),
  )
  assert.equal(decision.action, 'keep', 'no repeated switch-fail-fallback cycle')
  assert.match(decision.reason, /did not run earlier this session/)
  assert.match(decision.reason, /claude-haiku-5-5/)
})

test('a pinned tier also respects the unavailable ledger', () => {
  const decision = route(
    input('anything at all here', {
      forcedTier: 'advanced',
      unavailableModels: new Set(['claude-opus-5-5']),
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /did not run earlier this session/)
})

test('an unrelated model being unavailable does not block a valid switch', () => {
  const decision = route(
    input('Fix the typo in the README heading', {
      unavailableModels: new Set(['claude-opus-5-5']),
    }),
  )
  assert.equal(decision.action, 'switch')
  assert.equal(decision.model, 'claude-haiku-5-5')
})

test('every model the router can emit is a resolved id', () => {
  // The corpus drives all three tiers; none of them may yield an alias.
  for (const { prompt } of CORPUS) {
    for (const mode of ['fast', 'balanced', 'quality'] as const) {
      const decision = route(input(prompt, { config: { ...CONFIG, mode } }))
      if (decision.action === 'switch' && decision.model !== null) {
        assert.equal(
          isResolvedModelId(decision.model),
          true,
          `"${prompt}" in ${mode} mode emitted "${decision.model}", which is not a resolved id`,
        )
      }
    }
  }
})

test('modelTier still classifies the real ids correctly', () => {
  assert.equal(modelTier('claude-haiku-5-5'), 'light')
  assert.equal(modelTier('claude-sonnet-5-5'), 'balanced')
  assert.equal(modelTier('claude-opus-5-5'), 'advanced')
  assert.equal(modelTier('claude-opus-4-8'), 'advanced', 'the observed fallback model')
})

// --- Regression: a routed turn stays on its tier --------------------------
//
// Measured on a real session: step 0 produced 64 output tokens and step 2
// produced 1892, all three steps on claude-opus-5. Routing only the first step
// captured almost none of the saving while still paying for one cache
// transition, so a routed turn now holds its model for the whole run.

test('a routed turn continues on the model chosen at its first step', () => {
  const decision = route(
    input('Explain what the README says', {
      stepIndex: 2,
      turnId: 'T',
      turnModel: { turnId: 'T', model: 'claude-haiku-5-5' },
    }),
  )
  assert.equal(decision.action, 'switch')
  assert.equal(decision.model, 'claude-haiku-5-5')
  assert.match(decision.reason, /Continuing this turn/)
})

test('a continuation already on the turn model is left alone', () => {
  const decision = route(
    input('Explain what the README says', {
      stepIndex: 2,
      turnId: 'T',
      requestedModel: 'claude-haiku-5-5',
      turnModel: { turnId: 'T', model: 'claude-haiku-5-5' },
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /Continuing this turn on claude-haiku-5-5/)
})

test('a turn model that stopped working is not re-requested mid-turn', () => {
  const decision = route(
    input('Explain what the README says', {
      stepIndex: 2,
      turnId: 'T',
      turnModel: { turnId: 'T', model: 'claude-haiku-5-5' },
      unavailableModels: new Set(['claude-haiku-5-5']),
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /did not run, so the engine/)
})

test('a turn model from a different turn does not leak into this one', () => {
  const decision = route(
    input('Explain what the README says', {
      stepIndex: 2,
      turnId: 'T2',
      turnModel: { turnId: 'T1', model: 'claude-haiku-5-5' },
    }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /Continuation step/, 'falls through to the ordinary rule')
})

test('an unrouted turn still keeps its continuations on the engine model', () => {
  const decision = route(
    input('Explain what the README says', { stepIndex: 2, turnModel: null }),
  )
  assert.equal(decision.action, 'keep')
  assert.match(decision.reason, /preserve the prompt cache/)
})
