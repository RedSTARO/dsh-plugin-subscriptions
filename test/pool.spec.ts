/**
 * Explicit tiers: ownership and listing, member selection (priority failover
 * and quota-aware urgency with sticky hysteresis), stream failover, and
 * capability intersection. Members are fake adapters.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import './keep-alive.js'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PoolAdapter } from '../src/providers/pool.js'
import { unionAccountCatalogs } from '../src/providers/accounts.js'
import type { PoolMemberRef } from '../src/providers/pool-family.js'
import { accountKey, memberKey, PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'
import { OAuthEndpointError } from '../src/providers/common.js'
import type { ProviderUsage } from '../src/providers/common.js'
import type { ProviderId } from '../src/auth/store.js'
import type { AccountAwareAdapter } from '../src/providers/accounts.js'

/** Brand a string as a GenerateOptions sessionId (the loop-stamped session identity). */
const SessionId = (id: string): NonNullable<GenerateOptions['sessionId']> =>
  id as NonNullable<GenerateOptions['sessionId']>

const OPTIONS: GenerateOptions = { provider: 'codex', model: 'tier', messages: [] }

test('prepared tiers keep the accounts whose capabilities were resolved, even after the default changes', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  adapter.resolveOwnModel = async (provider, model, account?: string) => {
    if (account === 'a1') throw new Error('capabilities unavailable')
    return { provider, id: model, name: model, context: { contextWindow: 100 } }
  }
  let defaultAccount = 'a2'
  const { pool } = makePool({ codex: adapter }, {
    defaultAccount: async () => defaultAccount,
    tiers: { tier: [{ provider: 'codex', account: 'a1', model: 'm' }, { provider: 'codex', model: 'm' }] },
  })
  const prepared = await pool.prepareCall('codex', 'tier')
  defaultAccount = 'a3'
  await collect(prepared.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['a2'])
  const next = await pool.prepareCall('codex', 'tier')
  await collect(next.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['a2', 'a3'])
})

for (const withUsage of [false, true]) test(`pool handles terminal failure before content (usage=${withUsage}) like a thrown failure`, async () => {
  const adapter = new FakeAdapter(async function* (_options, account) {
    if (account === 'a1') {
      if (withUsage) yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'empty' } } }
    } else yield* serveOk()
  })
  const { pool } = makePool({ codex: adapter })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['a1', 'a2'])
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hi'))
})

test('pool preserves external terminal failure code and provider facts', async () => {
  const adapter = new FakeAdapter(async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: {
      code: 'EXTERNAL_PROVIDER_FAILURE', message: 'provider failed', status: 418, providerRetryAfterMs: 1234,
    } } }
  })
  const { pool } = makePool({ codex: adapter })
  await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'EXTERNAL_PROVIDER_FAILURE')
    assert.equal(error.failure.status, 418)
    assert.equal(error.failure.providerRetryAfterMs, 1234)
    return true
  })
  assert.deepEqual(adapter.accounts, ['a1'])
})

test('pool canonicalizes legacy aliases before deduplication', async () => {
  const adapter = new FakeAdapter((_options, account) => account === 'canonical'
    ? serveFail(new LlmError('try another account', 'TRANSPORT')) : serveOk())
  const pool = new PoolAdapter({
    adapters: { codex: adapter }, health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined), strategy: 'priority', switchMargin: 2,
    defaultAccount: async () => 'canonical',
    resolveAccount: async (_provider, account) => account === 'legacy' ? 'canonical' : account,
    tiers: { tier: [
      { provider: 'codex', model: 'm', account: 'legacy' },
      { provider: 'codex', model: 'm', account: 'canonical' },
      { provider: 'codex', model: 'm' },
      { provider: 'codex', model: 'm', account: 'other' },
    ] }, onWarn: () => {},
  })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(adapter.accounts, ['canonical', 'other'])
})

test('pool context intersects each account and each model, including same-provider tiers', async () => {
  const adapter = new FakeAdapter(() => serveOk())
  const visited: string[] = []
  adapter.resolveOwnModel = async (provider: string, model: string, account?: string) => {
    visited.push(`${model}/${account}`)
    return { provider, id: model, name: model, context: { contextWindow: account === 'small' ? 300000 : 872000 } }
  }
  const pool = new PoolAdapter({
    adapters: { codex: adapter }, health: new PoolHealthRegistry(),
    usage: new PoolUsageTracker(() => undefined), strategy: 'priority', switchMargin: 2,
    defaultAccount: async () => 'large', onWarn: () => {},
    tiers: { tier: [
      { provider: 'codex', model: 'm', account: 'large' },
      { provider: 'codex', model: 'm', account: 'small' },
      { provider: 'codex', model: 'other', account: 'large' },
    ] },
  })
  assert.equal((await pool.resolveModel('codex', 'tier')).context?.contextWindow, 300000)
  assert.deepEqual(visited, ['m/large', 'm/small', 'other/large'])
})

/** A scripted member adapter: serves chunks from `serve`, counts calls and the accounts used. */
class FakeAdapter extends LlmAdapter implements AccountAwareAdapter {
  calls = 0
  readonly accounts: string[] = []
  /** resolveModel calls that bypassed the own-model seam (must stay zero from the pool). */
  directResolves = 0

  constructor(
    private readonly serve: (options: GenerateOptions, account: string) => AsyncIterable<StreamChunk>,
    private readonly resolved: Partial<LlmResolvedModelInfo> = {},
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.directResolves += 1
    return this.resolveOwnModel(provider, model)
  }

  resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, ...this.resolved })
  }

  listOwnModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  clearAccountCatalog(): void {}

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamCore(options, 'default')
  }

  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    this.calls += 1
    this.accounts.push(account)
    yield* this.serve(options, account)
  }
}

async function* serveOk(text = 'hi'): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* serveFail(error: LlmError): AsyncIterable<StreamChunk> {
  throw error
}

async function* servePartial(error: LlmError): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'partial' }
  throw error
}

async function* serveEmpty(): AsyncIterable<StreamChunk> {
  // A stream that ends without a single chunk.
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

/** Two Codex accounts explicitly configured as members of one tier. */
const DEFAULT_TIERS: Record<string, PoolMemberRef[]> = {
  tier: [
    { provider: 'codex', account: 'a1', model: 'm' },
    { provider: 'codex', account: 'a2', model: 'm' },
  ],
}

interface PoolHarness {
  pool: PoolAdapter
  health: PoolHealthRegistry
  usage: PoolUsageTracker
  warnings: string[]
}

function makePool(
  adapters: Partial<Record<ProviderId, FakeAdapter>>,
  options: {
    strategy?: 'priority' | 'quota_aware' | 'quota_normalized'
    switchMargin?: number
    usage?: (provider: ProviderId, account: string) => (() => Promise<ProviderUsage>) | undefined
    tiers?: Record<string, PoolMemberRef[]>
    defaultAccount?: (provider: ProviderId) => Promise<string | undefined>
  } = {},
): PoolHarness {
  const health = new PoolHealthRegistry()
  const usage = new PoolUsageTracker(options.usage ?? (() => undefined))
  const warnings: string[] = []
  const pool = new PoolAdapter({
    adapters,
    health,
    usage,
    strategy: options.strategy ?? 'priority',
    switchMargin: options.switchMargin ?? 2,
    defaultAccount: options.defaultAccount ?? (async () => 'a1'),
    tiers: options.tiers ?? DEFAULT_TIERS,
    onWarn: message => { warnings.push(message) },
  })
  return { pool, health, usage, warnings }
}

test('unionAccountCatalogs keeps the first account\'s row and appends unique ids', async () => {
  const models = await unionAccountCatalogs(['plus', 'max'], account => Promise.resolve(
    account === 'plus'
      ? [{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }]
      : [
          { provider: 'claude', id: 'sonnet', name: 'Sonnet from Max' },
          { provider: 'claude', id: 'opus', name: 'Opus' },
        ],
  ))
  assert.deepEqual(models.map(model => model.id), ['sonnet', 'opus'])
  assert.equal(models[0].name, 'Sonnet')
})

test('unionAccountCatalogs reorders by catalog priority after the merge', async () => {
  const models = await unionAccountCatalogs(['plus', 'pro'], account => Promise.resolve(
    account === 'plus'
      ? [
          { provider: 'codex', id: 'gpt-5.6-terra', name: 'Terra', priority: 2 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.6-luna', name: 'Luna', priority: 3 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.5', name: 'GPT-5.5', priority: 7 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.4-mini', name: 'Mini', priority: 23 } as LlmModelInfo,
        ]
      : [
          { provider: 'codex', id: 'gpt-5.6-sol', name: 'Sol', priority: 1 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.6-terra', name: 'Terra', priority: 2 } as LlmModelInfo,
          { provider: 'codex', id: 'gpt-5.4', name: 'GPT-5.4', priority: 8 } as LlmModelInfo,
        ],
  ))
  assert.deepEqual(models.map(model => model.id), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-5.5',
    'gpt-5.4',
    'gpt-5.4-mini',
  ])
})

test('unionAccountCatalogs sits out an account that throws so siblings still list', async () => {
  const models = await unionAccountCatalogs(
    ['expired', 'ok'],
    account => account === 'ok'
      ? Promise.resolve([{ provider: 'codex', id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }])
      : Promise.reject(new Error('refresh failed')),
  )
  assert.deepEqual(models.map(model => model.id), ['gpt-5.6-sol'])
})

test('unionAccountCatalogs sits out an account that exceeds the timeout', async () => {
  const started = Date.now()
  const models = await unionAccountCatalogs(
    ['plus', 'max'],
    (account, signal) => {
      if (account === 'plus') {
        return Promise.resolve([{ provider: 'claude', id: 'sonnet', name: 'Sonnet' }])
      }
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    },
    { timeoutMs: 20 },
  )
  assert.deepEqual(models.map(model => model.id), ['sonnet'])
  assert.ok(Date.now() - started < 500)
})

test('the pool owns and lists only explicit tiers under the first member’s provider', async () => {
  const { pool } = makePool(
    { codex: new FakeAdapter(() => serveOk()), claude: new FakeAdapter(() => serveOk()) },
    { tiers: { tier: [{ provider: 'codex', model: 'm' }, { provider: 'claude', model: 'm' }] } },
  )
  assert.deepEqual(await pool.modelsForProvider('codex'), [{ provider: 'codex', id: 'tier', name: 'tier' }])
  assert.deepEqual(await pool.modelsForProvider('claude'), [])
  assert.equal(await pool.owns('codex', 'tier'), true)
  assert.equal(await pool.owns('claude', 'tier'), false)
  assert.equal(await pool.owns('codex', 'm'), false, 'a member’s wire id is not a tier')
  await assert.rejects(pool.resolveModel('codex', 'm'), { code: 'NO_ADAPTER' })
  await assert.rejects(collect(pool.stream({ ...OPTIONS, provider: 'claude' })), { code: 'NO_ADAPTER' })
})

test('unregistered members are skipped without moving the tier to another provider', async () => {
  const codex = new FakeAdapter((options, account) => serveOk(`${options.provider}/${account}/${options.model}`))
  const { pool } = makePool({ codex }, { tiers: {
    tier: [{ provider: 'claude', model: 'other' }, { provider: 'codex', account: 'a2', model: 'm' }],
    unregistered: [{ provider: 'grok', model: 'unavailable' }],
    empty: [],
  } })
  assert.deepEqual(await pool.modelsForProvider('claude'), [{ provider: 'claude', id: 'tier', name: 'tier' }])
  assert.deepEqual(await pool.modelsForProvider('codex'), [])
  assert.deepEqual(await pool.modelsForProvider('grok'), [])
  assert.equal(await pool.owns('grok', 'unregistered'), false)
  const prepared = await pool.prepareCall('claude', 'tier')
  const chunks = await collect(prepared.stream({ ...OPTIONS, provider: 'claude' }))
  assert.equal((chunks[0] as { text: string }).text, 'codex/a2/m')
})

test('reserved account model IDs cannot be configured as tiers', async () => {
  const codex = new FakeAdapter(() => serveOk())
  const reserved = '~account:a1:m'
  const { pool } = makePool({ codex }, { tiers: { [reserved]: DEFAULT_TIERS.tier } })
  assert.deepEqual(await pool.modelsForProvider('codex'), [])
  assert.equal(await pool.owns('codex', reserved), false)
  await assert.rejects(pool.resolveModel('codex', reserved), { code: 'NO_ADAPTER' })
  await assert.rejects(collect(pool.stream({ ...OPTIONS, model: reserved })), { code: 'NO_ADAPTER' })
  assert.deepEqual(codex.accounts, [])
})

test('tier definitions are detached from the initial config', async () => {
  const codex = new FakeAdapter((options, account) => serveOk(`${account}/${options.model}`))
  const member: PoolMemberRef = { provider: 'codex', account: 'a1', model: 'm' }
  const tiers: Record<string, PoolMemberRef[]> = { tier: [member] }
  const { pool } = makePool({ codex }, { tiers })
  member.account = 'a2'
  tiers.tier.unshift({ provider: 'codex', account: 'a3', model: 'other' })
  tiers.added = tiers.tier
  delete tiers.tier
  assert.equal(await pool.owns('codex', 'added'), false)
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1/m')
})

test('priority: the first healthy account serves', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(codex.calls, 1)
})

test('priority: an unpinned tier member uses the live default or skips when none exists', async () => {
  const codex = new FakeAdapter(() => serveOk('codex'))
  let account: string | undefined = 'alice'
  const { pool } = makePool({ codex }, {
    tiers: { tier: [{ provider: 'codex', model: 'm' }, { provider: 'codex', account: 'bob', model: 'm' }] },
    defaultAccount: async () => account,
  })
  await collect(pool.stream(OPTIONS))
  account = undefined
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['alice', 'bob'])
})

test('priority: a cooling account is skipped', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2'])
})

test('priority: a sticky session keeps its account after the leader recovers', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, health } = makePool({ codex })
  const options = { ...OPTIONS, sessionId: SessionId('s1') }
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 60_000, 'QUOTA')
  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])
  health.clear('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a2', 'a2'])
})

/** Usage fetchers reading a mutable snapshot, keyed by provider or provider/account. */
function usageFetchers(data: Record<string, ProviderUsage>) {
  return (provider: ProviderId, account: string): (() => Promise<ProviderUsage>) | undefined => {
    const snapshot = data[`${provider}/${account}`] ?? data[provider]
    return snapshot === undefined ? undefined : () => Promise.resolve(snapshot)
  }
}

/** A usage snapshot with one session window of `usedPercent`, resetting in `horizonMs`. */
function windowUsage(usedPercent: number, horizonMs: number): ProviderUsage {
  return {
    supported: true,
    windows: [{ kind: 'session', usedPercent, resetsAt: Date.now() + horizonMs }],
  }
}

test('quota_aware: the most urgent window (soon reset, plenty left) wins', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy: 'quota_aware',
    usage: usageFetchers({
      'codex/a1': windowUsage(50, 5 * 60 * 60_000),
      'codex/a2': windowUsage(10, 30 * 60_000),
    }),
  })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

for (const strategy of ['quota_aware', 'quota_normalized'] as const) test(`${strategy}: independently selects across mixed session and weekly windows`, async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  // a1: Session window has 3h left (ratio ~1.33), weekly window has 6d left (ratio ~1.05)
  // a2: Session window has 5h left (ratio 1.0), weekly window has 36h (~1.5d) left with 95% quota (ratio ~4.4)
  // Under absolute ms scoring, a1's 3h session would dwarf a2's 36h weekly window.
  // Under normalized burn rate ratios, a2's expiring weekly quota correctly outranks a1.
  const { pool } = makePool({ codex }, {
    strategy,
    usage: usageFetchers({
      'codex/a1': {
        supported: true,
        windows: [
          { kind: 'session', durationMs: 18000000, usedPercent: 20, resetsAt: Date.now() + 3 * 60 * 60_000 },
          { kind: 'weekly', durationMs: 604800000, usedPercent: 10, resetsAt: Date.now() + 6 * 24 * 60 * 60_000 },
        ],
      },
      'codex/a2': {
        supported: true,
        windows: [
          { kind: 'session', durationMs: 18000000, usedPercent: 0, resetsAt: Date.now() + 5 * 60 * 60_000 },
          { kind: 'weekly', durationMs: 604800000, usedPercent: 5, resetsAt: Date.now() + 36 * 60 * 60_000 },
        ],
      },
    }),
  })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, strategy === 'quota_aware' ? 'a1' : 'a2')
})

for (const strategy of ['quota_aware', 'quota_normalized'] as const) test(`${strategy}: a near-full account is deferred behind a healthy account`, async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy,
    usage: usageFetchers({
      'codex/a1': windowUsage(50, 5 * 60 * 60_000),
      'codex/a2': windowUsage(96, 30 * 60_000),
    }),
  })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a1'])
})

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) {
  for (const full of [100, 105]) test(`${strategy}: ${full}% never spends credits ahead of 95%`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': windowUsage(full, 60_000),
      'codex/a2': windowUsage(95, 86_400_000),
    }) })
    for (let i = 0; i < 3; i++) await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('credits') }))
    assert.deepEqual(codex.accounts, ['a2', 'a2', 'a2'])
  })

  test(`${strategy}: all exhausted accounts stop with actionable quota notice, without requests`, async () => {
    const codex = new FakeAdapter(() => serveOk('would spend credits'))
    const { pool, warnings } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': windowUsage(100, 60_000),
      'codex/a2': windowUsage(105, 120_000),
    }) })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'QUOTA')
      assert.match(error.message, /all currently usable accounts.*exhausted subscription quota/)
      assert.match(error.message, /no remaining Codex credits/)
      assert.match(error.message, /Settings > Subscriptions/)
      return true
    })
    assert.deepEqual(codex.accounts, [])
    assert.ok(warnings.some(message => message.includes('exhausted subscription quota')))
  })

  test(`${strategy}: remaining credits keep a fully used account available after included quota`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '13677.11' } }
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': funded,
      'codex/a2': windowUsage(100, 120_000),
    }) })
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a1'])
  })

  test(`${strategy}: included quota is spent before a credit-funded account`, async () => {
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const funded = { ...windowUsage(100, 60_000), credits: { hasCredits: true, unlimited: false, balance: '9' } }
    const { pool } = makePool({ codex }, { strategy, usage: usageFetchers({
      'codex/a1': funded,
      'codex/a2': windowUsage(50, 86_400_000),
    }) })
    await collect(pool.stream(OPTIONS))
    assert.deepEqual(codex.accounts, ['a2'])
  })

  test(`${strategy}: sticky account loses eligibility once exhausted and returns after reset`, async () => {
    let firstUsed = 10
    const codex = new FakeAdapter((_options, account) => serveOk(account))
    const { pool, usage } = makePool({ codex }, { strategy,
      usage: (_provider, account) => async () => windowUsage(account === 'a1' ? firstUsed : 96, 60_000),
    })
    const options = { ...OPTIONS, sessionId: SessionId('sticky-reset') }
    await collect(pool.stream(options))
    firstUsed = 100
    usage.invalidate('codex', 'a1')
    await collect(pool.stream(options))
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    firstUsed = 0
    usage.invalidate('codex', 'a1')
    // A new session has no priority stickiness to the second account.
    await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('after-reset') }))
    assert.equal(codex.accounts.at(-1), 'a1')
  })
}

test('quota_aware: near-full accounts rank by remaining quota rather than pool order', async () => {
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, { strategy: 'quota_aware', usage: usageFetchers({
    'codex/a1': windowUsage(99, 86_400_000),
    'codex/a2': windowUsage(95, 86_400_000),
  }) })
  await collect(pool.stream(OPTIONS))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: fallback failure never falls through to a known exhausted account', async () => {
  const codex = new FakeAdapter((_options, account) => account === 'a1'
    ? serveOk('would spend credits') : serveFail(new LlmError('offline', 'TRANSPORT')))
  const { pool } = makePool({ codex }, { strategy: 'quota_aware', usage: usageFetchers({
    'codex/a1': windowUsage(100, 60_000),
    'codex/a2': windowUsage(95, 60_000),
  }) })
  await assert.rejects(collect(pool.stream(OPTIONS)))
  assert.deepEqual(codex.accounts, ['a2'])
})

test('quota_aware: an account without telemetry sinks behind a measured one', async () => {
  const copilot = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ copilot }, {
    strategy: 'quota_aware',
    tiers: { tier: [
      { provider: 'copilot', account: 'a1', model: 'm' },
      { provider: 'copilot', account: 'a2', model: 'm' },
    ] },
    // a1 has no fetcher (urgency 0); a2 is measured — even 90% used wins.
    usage: usageFetchers({ 'copilot/a2': windowUsage(90, 60 * 60_000) }),
  })
  await collect(pool.stream({ ...OPTIONS, provider: 'copilot' }))
  assert.deepEqual(copilot.accounts, ['a2'])
})

test('quota_aware: hysteresis holds the sticky account until the margin is beaten', async () => {
  const data: Record<string, ProviderUsage> = {
    'codex/a1': windowUsage(0, 100 * 60_000),
    'codex/a2': windowUsage(0, 10 * 60_000),
  }
  const usage = usageFetchers(data)
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool, usage: tracker } = makePool({ codex }, { strategy: 'quota_aware', switchMargin: 2, usage })
  const options = { ...OPTIONS, sessionId: SessionId('s1') }

  await collect(pool.stream(options))
  assert.deepEqual(codex.accounts, ['a2'])

  data['codex/a2'] = windowUsage(0, 100 * 60_000)
  data['codex/a1'] = windowUsage(0, 60 * 60_000)
  tracker.invalidate('codex')
  const chunks = await collect(pool.stream(options))
  assert.equal((chunks[0] as { text: string }).text, 'a2')

  data['codex/a1'] = windowUsage(0, 30 * 60_000)
  tracker.invalidate('codex')
  const switched = await collect(pool.stream(options))
  assert.equal((switched[0] as { text: string }).text, 'a1')
})

test('stream: a pre-chunk quota failure cools the whole account and fails over', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('limited', 'RATE_LIMIT', { providerRetryAfterMs: 42_000 }))
      : serveOk('a2'))
  const { pool, health, usage, warnings } = makePool({ codex }, {
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => {
        usageCalls.push(account)
        return Promise.resolve(windowUsage(10, 60 * 60_000))
      }
    },
  })
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.deepEqual(codex.accounts, ['a1', 'a2'])
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), false)
  assert.equal(health.isMemberAvailable('codex', 'a1', 'other-model'), false)
  assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
  assert.equal(warnings.some(message => message.includes('trying the next member')), true)
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 2)
})

test('stream: a claude quota failure cools only the failing member', async () => {
  const claude = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveFail(new LlmError('lane full', 'QUOTA')) : serveOk('a2'))
  const { pool, health } = makePool({ claude }, { tiers: { tier: [
    { provider: 'claude', account: 'a1', model: 'claude-opus-5' },
    { provider: 'claude', account: 'a2', model: 'claude-opus-5' },
  ] } })
  await collect(pool.stream({ ...OPTIONS, provider: 'claude' }))
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-opus-5'), false)
  assert.equal(health.isMemberAvailable('claude', 'a1', 'claude-sonnet-5'), true)
})

test('stream: a transient failure does not invalidate the usage snapshot', async () => {
  const usageCalls: string[] = []
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveFail(new LlmError('boom', 'SERVER')) : serveOk('a2'))
  const { pool, usage } = makePool({ codex }, {
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => {
        usageCalls.push(account)
        return Promise.resolve(windowUsage(10, 60 * 60_000))
      }
    },
  })
  const member = { provider: 'codex' as const, account: 'a1', model: 'm' }
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
  await collect(pool.stream(OPTIONS))
  await usage.quotaFor(member)
  assert.equal(usageCalls.length, 1)
})

test('stream: quota_aware selection never re-hits a usage endpoint still cooling down from a 429 (issue #46)', async () => {
  // Every quota_aware stream() re-consults quotaFor for every usable member
  // (see select() above), so a real completion loop calls it once per
  // request. Anthropic's usage endpoint rate-limits progressively — each hit
  // inside the retry-after window pushes the next one further out — so
  // retrying it on every request permanently locks the account out.
  const usageCalls: string[] = []
  const error = new OAuthEndpointError('claude usage token endpoint error (HTTP 429)', 429, undefined, 60_000)
  const codex = new FakeAdapter((_options, account) => serveOk(account))
  const { pool } = makePool({ codex }, {
    strategy: 'quota_aware',
    usage: (provider, account) => {
      if (provider !== 'codex' || account !== 'a1') return undefined
      return () => { usageCalls.push(account); return Promise.reject(error) }
    },
  })
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  await collect(pool.stream(OPTIONS))
  assert.equal(usageCalls.length, 1, 'three requests in a row must cost at most one usage-endpoint hit')
})

test('stream: a caller abandoning the stream closes the member stream', async () => {
  let closed = false
  async function* longServe(): AsyncIterable<StreamChunk> {
    try {
      yield { type: 'text-delta', index: 0, text: 'a' }
      yield { type: 'text-delta', index: 0, text: 'b' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      closed = true
    }
  }
  const { pool } = makePool({ codex: new FakeAdapter(() => longServe()) })
  for await (const chunk of pool.stream(OPTIONS)) {
    void chunk
    break
  }
  assert.equal(closed, true)
})

test('stream: a post-chunk failure propagates without switching accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? servePartial(new LlmError('boom', 'SERVER')) : serveOk('a2'))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => error instanceof LlmError && error.code === 'SERVER',
  )
  assert.deepEqual(codex.accounts, ['a1'])
})

test('stream: request-fault failures rethrow without trying other accounts', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('too long', 'CONTEXT_WINDOW_EXCEEDED'))
      : serveOk('a2'))
  const { pool, health } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => error instanceof LlmError && error.code === 'CONTEXT_WINDOW_EXCEEDED',
  )
  assert.deepEqual(codex.accounts, ['a1'])
  assert.equal(health.isAvailable(memberKey('codex', 'a1', 'm')), true)
})

test('stream: an empty completion fails over without parking the member', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1'
      ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
      : serveOk('a2'))
  const { pool, health } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
  assert.equal(health.isMemberAvailable('codex', 'a1', 'm'), true)
})

test('stream: empty completions in one session do not stall another session', async () => {
  const codex = new FakeAdapter((options, account) =>
    options.sessionId === SessionId('poison')
      ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
      : serveOk(account))
  const { pool } = makePool({ codex })
  await assert.rejects(collect(pool.stream({ ...OPTIONS, sessionId: SessionId('poison') })), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'EMPTY_RESPONSE')
    assert.equal(error.failure.providerRetryAfterMs, undefined)
    return true
  })
  const chunks = await collect(pool.stream({ ...OPTIONS, sessionId: SessionId('healthy') }))
  assert.equal((chunks[0] as { text: string }).text, 'a1')
  assert.deepEqual(codex.accounts, ['a1', 'a2', 'a1'])
})

for (const strategy of ['priority', 'quota_aware', 'quota_normalized'] as const) test(`stream: ${strategy} gives no wait when the member with an empty completion can retry at once`, async () => {
  for (const limitMs of [60 * 60_000, 3 * 24 * 60 * 60_000]) {
    let empties = 0
    const codex = new FakeAdapter((_options, account) => {
      if (account === 'a1') return serveFail(new LlmError('usage limit', 'RATE_LIMIT', { providerRetryAfterMs: limitMs }))
      return empties++ === 0
        ? serveFail(new LlmError('model returned a completed response with no content', 'EMPTY_RESPONSE'))
        : serveOk(account)
    })
    const { pool, health } = makePool({ codex }, { strategy })
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'EMPTY_RESPONSE')
      assert.equal(error.failure.providerRetryAfterMs, undefined, `a1's ${limitMs} ms limit must not set the wait`)
      return true
    })
    assert.equal(health.isMemberAvailable('codex', 'a2', 'm'), true)
    const chunks = await collect(pool.stream(OPTIONS))
    assert.equal((chunks[0] as { text: string }).text, 'a2')
    assert.deepEqual(codex.accounts, ['a1', 'a2', 'a2'])
  }
})

test('stream: an empty first stream counts as a transient failure', async () => {
  const codex = new FakeAdapter((_options, account) =>
    account === 'a1' ? serveEmpty() : serveOk('a2'))
  const { pool } = makePool({ codex })
  const chunks = await collect(pool.stream(OPTIONS))
  assert.equal((chunks[0] as { text: string }).text, 'a2')
})

test('stream: an exhausted pool throws RATE_LIMIT with the earliest recovery hint', async () => {
  const codex = new FakeAdapter((_options, account) =>
    serveFail(new LlmError(account, 'RATE_LIMIT', {
      providerRetryAfterMs: account === 'a1' ? 42_000 : 90_000,
    })))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'RATE_LIMIT')
      const retryAfter = error.failure.providerRetryAfterMs
      assert.ok(retryAfter !== undefined && retryAfter > 0 && retryAfter <= 42_000)
      assert.match(error.message, /2 of 2 member\(s\) failed; last codex\/a2\/m \(RATE_LIMIT: a2\)/)
      assert.match(error.message, /earliest member recovers in \d+s/)
      return true
    },
  )
})

test('Codex stream overload preserves the reported seconds through pool exhaustion', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const { ResponsesStreamTranslator } = await import('../src/translate/responses.js')
  const codex = new FakeAdapter(async function* () {
    new ResponsesStreamTranslator().push({ type: 'response.failed', response: { error: {
      code: 'server_is_overloaded', message: 'busy', headers: { 'retry-after-ms': null, 'retry-after': '120' },
    } } })
  })
  const { pool } = makePool({ codex })
  for (const expected of [120000, 30000]) {
    await assert.rejects(collect(pool.stream(OPTIONS)), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'SERVER')
      assert.equal(error.failure.providerRetryAfterMs, expected)
      return true
    })
    assert.deepEqual(codex.accounts, ['a1', 'a2'])
    t.mock.timers.tick(90000)
  }
})

test('stream: a transport failure on a single-member pool is reported as TRANSPORT, not RATE_LIMIT (issue #139)', async () => {
  const transport = new LlmError('codex API request failed: ECONNRESET', 'TRANSPORT')
  const codex = new FakeAdapter(() => serveFail(transport))
  const { pool, health, warnings } = makePool({ codex }, {
    tiers: { tier: [{ provider: 'codex', account: 'only', model: 'm' }] },
  })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'TRANSPORT', 'no member is cooling, so the code must be the member\'s own')
      assert.equal(error.failure.providerRetryAfterMs, undefined)
      assert.equal(error.cause, transport, 'the cause chain is kept')
      assert.equal(
        error.message,
        'pool "tier" exhausted: 1 of 1 member(s) failed; last codex/only/m (TRANSPORT: codex API request failed: ECONNRESET)',
      )
      return true
    },
  )
  assert.equal(health.isMemberAvailable('codex', 'only', 'm'), true, 'a transport blip records no cooldown')
  assert.ok(warnings.some(message => message.startsWith('pool "tier" exhausted: 1 of 1 member(s) failed')), 'the exhaustion is logged')
})

test('stream: a pool whose every member is already cooling reports the cooling reason (issue #139)', async () => {
  const codex = new FakeAdapter(() => serveOk())
  const { pool, health } = makePool({ codex })
  const now = Date.now()
  health.markUnavailable(memberKey('codex', 'a1', 'm'), 90_000, 'SERVER', now)
  health.markUnavailable(accountKey('codex', 'a2'), 24 * 3_600_000, 'AUTH', now)
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'SERVER', 'the earliest-recovering record names the code')
      const retryAfter = error.failure.providerRetryAfterMs
      assert.ok(retryAfter !== undefined && retryAfter > 0 && retryAfter <= 90_000)
      assert.match(error.message, /^pool "tier" exhausted: every member is cooling down; codex\/a1\/m \(SERVER\) recovers in 1m\d\ds$/)
      return true
    },
  )
  assert.equal(codex.calls, 0)
})

test('stream: a mixed failover keeps the last member\'s code with the cooling member\'s recovery hint', async () => {
  const codex = new FakeAdapter((_options, account) =>
    serveFail(account === 'a1'
      ? new LlmError('quota', 'QUOTA', { providerRetryAfterMs: 300_000 })
      : new LlmError('socket hang up', 'TRANSPORT')))
  const { pool } = makePool({ codex })
  await assert.rejects(
    collect(pool.stream(OPTIONS)),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'TRANSPORT')
      assert.ok((error.failure.providerRetryAfterMs ?? 0) > 0, 'a1\'s quota cooldown still yields the hint')
      assert.match(error.message, /last codex\/a2\/m \(TRANSPORT: socket hang up\); earliest member recovers in (5m00s|4m5\ds)/)
      return true
    },
  )
})

test('resolveModel presents the configured alias, not a member model id', async () => {
  const { pool } = makePool({ codex: new FakeAdapter(() => serveOk()) })
  const resolved = await pool.resolveModel('codex', OPTIONS.model)
  assert.equal(resolved.id, OPTIONS.model)
  assert.equal(resolved.name, OPTIONS.model)
})

test('resolveModel intersects member capabilities conservatively', async () => {
  const first = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 200_000 },
    defaultMaxTokens: 128_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('low'), name: 'Low' },
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('high'),
    },
    inputModalities: ['text', 'image'],
  })
  const second = new FakeAdapter(() => serveOk(), {
    context: { contextWindow: 100_000 },
    defaultMaxTokens: 64_000,
    reasoning: {
      efforts: [
        { id: ReasoningEffortId('medium'), name: 'Medium' },
        { id: ReasoningEffortId('high'), name: 'High' },
      ],
      defaultEffort: ReasoningEffortId('medium'),
    },
    inputModalities: ['text'],
  })
  const smart: PoolMemberRef[] = [
        { provider: 'codex', account: 'a1', model: 'big' },
        { provider: 'claude', account: 'a1', model: 'small' },
  ]
  const { pool } = makePool({ codex: first, claude: second }, { tiers: { smart } })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(resolved.defaultMaxTokens, 64_000)
  assert.deepEqual(resolved.reasoning?.efforts.map(effort => effort.id), ['medium', 'high'])
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
  assert.deepEqual(resolved.inputModalities, ['text'])
})

/** A member whose resolveModel always fails (misconfigured id, logged out). */
class FailingResolveAdapter extends FakeAdapter {
  constructor() {
    super(() => serveOk())
  }

  override resolveOwnModel(): Promise<LlmResolvedModelInfo> {
    return Promise.reject(new LlmError('logged out', 'AUTH'))
  }
}

test('resolveModel skips a member that fails to resolve and warns once', async () => {
  const ok = new FakeAdapter(() => serveOk(), { context: { contextWindow: 200_000 } })
  const smart: PoolMemberRef[] = [
        { provider: 'codex', account: 'a1', model: 'm' },
        { provider: 'claude', account: 'a1', model: 'm' },
  ]
  const { pool, warnings } = makePool({ codex: ok, claude: new FailingResolveAdapter() }, { tiers: { smart } })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.context?.contextWindow, 200_000)
  await pool.resolveModel('codex', 'smart')
  assert.equal(warnings.filter(message => message.includes('failed to resolve')).length, 1)
})

test('resolveModel throws NO_ADAPTER only when every member fails to resolve', async () => {
  const { pool } = makePool({
    codex: new FailingResolveAdapter(),
  })
  await assert.rejects(
    pool.resolveModel('codex', OPTIONS.model),
    (error: unknown) => error instanceof LlmError && error.code === 'NO_ADAPTER',
  )
})

test('resolveModel reports unknown modalities when members share none', async () => {
  const smart: PoolMemberRef[] = [
        { provider: 'codex', account: 'a1', model: 'vision' },
        { provider: 'claude', account: 'a1', model: 'text' },
  ]
  const { pool } = makePool({
    codex: new FakeAdapter(() => serveOk(), { inputModalities: ['image'] }),
    claude: new FakeAdapter(() => serveOk(), { inputModalities: ['text'] }),
  }, { tiers: { smart } })
  const resolved = await pool.resolveModel('codex', 'smart')
  assert.equal(resolved.inputModalities, undefined)
})

test('resolveModel: a pool id equal to the catalog wire id cannot recurse', async () => {
  const codex = new FakeAdapter(() => serveOk(), { context: { contextWindow: 100_000 } })
  const { pool } = makePool({ codex })
  const resolved = await pool.resolveModel('codex', OPTIONS.model)
  assert.equal(resolved.context?.contextWindow, 100_000)
  assert.equal(codex.directResolves, 0, 'member resolution went through resolveOwnModel')
})
