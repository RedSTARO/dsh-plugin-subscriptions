import './keep-alive.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, LlmError, LlmRuntime, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AccountPreferencesAdapter } from '../src/providers/account-preferences.js'
import { accountModelId, parseAccountModelId } from '../src/account-model-id.js'
import { ProviderSettingsStore, validatePreferences } from '../src/provider-settings.js'
import { PoolAdapter } from '../src/providers/pool.js'
import { PoolHealthRegistry } from '../src/providers/pool-health.js'
import { PoolUsageTracker } from '../src/providers/pool-usage.js'

class Raw extends LlmAdapter {
  calls: string[] = []
  failAccount?: string
  async listOwnModels(provider: string, account?: string) { return [{ provider, id: 'm:/模型', name: 'Model' }, ...(account === 'b' ? [{ provider, id: 'exclusive', name: 'Exclusive' }] : [])] }
  async resolveOwnModel(provider: string, model: string, account?: string) { this.calls.push(`resolve:${account}:${model}`); return { provider, id: model, name: 'Model', context: { contextWindow: account === 'b' ? 200 : 100 } } }
  clearAccountCatalog() {}
  async *stream(): AsyncIterable<StreamChunk> { throw new Error('default path forbidden') }
  async *streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> { this.calls.push(`stream:${account}:${options.model}`); if (this.failAccount === account) throw new LlmError('quota exhausted', 'RATE_LIMIT'); yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } }
}
const options = (model: string): GenerateOptions => ({ provider: 'codex', model, messages: [] })
async function consume(route: LlmAdapter, id: string) { for await (const _ of route.stream(options(id))) { /* collect */ } }

test('registered account routes preserve provider retry policy in the DSH runtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-runtime-'))
  const raw = new Raw()
  const policy = resolveRetryPolicy({ mode: 'normal', maxRetries: 9, backoff: { maxDelayMs: 7200000 } }, 'test')
  raw.providerRetryPolicy = () => policy
  const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw,
    settings: new ProviderSettingsStore(join(dir, 'settings.json')), accounts: async () => [{ key: 'a', label: 'A' }], pool: () => undefined })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['codex'], route)
  try { assert.deepEqual(llm.providerRetryPolicy('codex'), policy) }
  finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('legacy model IDs stay bound to the actual configured default account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-prepared-'))
  const raw = new Raw()
  let order = ['b', 'a']
  const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw,
    settings: new ProviderSettingsStore(join(dir, 'settings.json')), accounts: async () => order.map(key => ({ key, label: key })),
    pool: () => undefined })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['codex'], route)
  try {
    const prepared = await llm.prepareCall({ provider: 'codex', model: 'm:/模型' })
    assert.equal(prepared.context?.contextWindow, 200)
    order = ['a', 'b']
    for await (const _ of prepared.stream({ ...prepared.config, messages: [] })) { /* drain */ }
    assert.ok(raw.calls.includes('stream:b:m:/模型'), raw.calls.join(', '))
    assert.equal(raw.calls.some(call => call.startsWith('stream:a:')), false)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('DSH capability preparation promptly settles when cancelled during discovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-abort-'))
  const raw = new Raw()
  let release!: () => void
  let enter!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { enter = resolve })
  raw.listOwnModels = async provider => { enter(); await gate; return [{ provider, id: 'm:/模型', name: 'Model' }] }
  const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw,
    settings: new ProviderSettingsStore(join(dir, 'settings.json')), accounts: async () => [{ key: 'a', label: 'A' }], pool: () => undefined })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['codex'], route)
  const controller = new AbortController()
  const reason = new DOMException('Test cancelled', 'AbortError')
  try {
    const pending = llm.prepareCall({ provider: 'codex', model: 'm:/模型' }, controller.signal).then(() => 'resolved', error => error)
    await entered
    controller.abort(reason)
    const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('hung'), 100))])
    assert.equal(result, reason)
  } finally { release(); dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('a prepared account route fails if its account is removed before dispatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-revoked-'))
  const raw = new Raw()
  const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
  let keys = ['a', 'b']
  const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw, settings,
    accounts: async () => keys.map(key => ({ key, label: key })), pool: () => undefined })
  const llm = new LlmRuntime(new Context())
  const dispose = llm.registerAdapter(['codex'], route)
  try {
    const prepared = await llm.prepareCall({ provider: 'codex', model: accountModelId('a', 'm:/模型') })
    keys = ['b']
    const chunks: StreamChunk[] = []
    for await (const chunk of prepared.stream({ ...prepared.config, messages: [] })) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error' && chunk.reason.failure.code === 'MISSING_CREDENTIAL'))
    assert.equal(raw.calls.some(call => call.startsWith('stream:')), false)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('model display names decorate per-account routes without changing routing or capabilities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-display-names-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw, settings,
      accounts: async () => [{ key: 'a', label: 'A' }], pool: () => undefined })
    await settings.set('codex', { modelDisplayNames: { 'm:/模型': '主力模型' }, accounts: { a: { alias: '主账号' } } })
    const id = accountModelId('a', 'm:/模型')
    const models = await route.listModels('codex')
    assert.deepEqual(models.map(model => model.id), [id])
    assert.equal(models.find(m => m.id === id)?.name, '主账号 · 主力模型')
    const resolved = await route.resolveModel('codex', id)
    assert.equal(resolved.name, '主账号 · 主力模型')
    assert.equal(resolved.id, id)
    assert.equal(resolved.context?.contextWindow, 100)
    await consume(route, id)
    assert.ok(raw.calls.includes('stream:a:m:/模型'))
    assert.equal((await raw.listOwnModels('codex'))[0].name, 'Model')
    await settings.set('codex', {})
    assert.equal((await route.listModels('codex'))[0].name, 'A · Model')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('legacy account preference fields remain safely validated during migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-preferences-'))
  try {
    const store = new ProviderSettingsStore(join(dir, 'settings.json'))
    await store.set('codex', { accounts: JSON.parse('{"__proto__":{"alias":"  Work  ","poolEnabled":false,"independentEntry":true,"poolModels":[]},"b":{}}') })
    const prefs = new ProviderSettingsStore(store.path).get('codex').accounts!
    assert.equal(prefs['__proto__'].alias, 'Work')
    for (const account of [{ poolEnabled: 'true' }, { independentEntry: 1 }, { poolModels: [null] }, { alias: 3 }, []]) assert.throws(() => validatePreferences('codex', { accounts: { a: account } }))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('every account has an independent route bound to its credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-route-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    let accounts = [{ key: 'a:/账户', label: 'Original' }, { key: 'b', label: 'Other' }]
    const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw, settings, accounts: async () => accounts, pool: () => undefined })
    const id = accountModelId('a:/账户', 'm:/模型')
    assert.deepEqual(parseAccountModelId(id), { account: 'a:/账户', model: 'm:/模型' })
    await settings.set('codex', { accounts: { 'a:/账户': { alias: 'Work', independentEntry: false, poolEnabled: false, poolModels: [] } } })
    assert.equal((await route.listModels('codex')).find(model => model.id === id)?.name, 'Work · Model')
    assert.equal((await route.resolveModel('codex', id)).context?.contextWindow, 100)
    assert.equal((await route.resolveModel('codex', accountModelId('b', 'm:/模型'))).context?.contextWindow, 200)
    await consume(route, id)
    assert.ok(raw.calls.includes('stream:a:/账户:m:/模型'))
    const other = accountModelId('b', 'm:/模型')
    await consume(route, other)
    assert.ok(raw.calls.includes('stream:b:m:/模型'))
    raw.failAccount = 'a:/账户'
    const beforeFailure = raw.calls.length
    await assert.rejects(consume(route, id), /quota exhausted/)
    assert.deepEqual(raw.calls.slice(beforeFailure), ['resolve:a:/账户:m:/模型', 'stream:a:/账户:m:/模型'])
    delete raw.failAccount
    await settings.set('codex', { accounts: { 'a:/账户': { independentEntry: true }, b: { independentEntry: false } } })
    assert.equal((await route.listModels('codex')).some(model => model.id === other), true)
    // A bare model that only the secondary account has cannot use it implicitly.
    await assert.rejects(consume(route, 'exclusive'), { code: 'NO_ADAPTER' })
    await consume(route, accountModelId('b', 'exclusive'))
    accounts = accounts.filter(account => account.key === 'b')
    await assert.rejects(consume(route, id), { code: 'MISSING_CREDENTIAL' })
    await assert.rejects(route.resolveModel('codex', id), { code: 'MISSING_CREDENTIAL' })
    accounts = []
    await assert.rejects(consume(route, '~account:broken'), /Invalid/)
    await assert.rejects(consume(route, '~account:%ZZ:m'), /Invalid/)
    await assert.rejects(consume(route, 'm:/模型'), { code: 'MISSING_CREDENTIAL' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('only explicit tiers honor legacy pool exclusions and may fail over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-tier-'))
  try {
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Raw()
    let pool: PoolAdapter | undefined
    const accounts = ['a', 'b'].map(key => ({ key, label: key }))
    const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw, settings, accounts: async () => accounts, pool: () => pool })
    const model = 'm:/模型'
    pool = new PoolAdapter({ adapters: { codex: route.poolMember() }, health: new PoolHealthRegistry(), usage: new PoolUsageTracker(() => undefined),
      strategy: 'priority', switchMargin: 2, defaultAccount: async () => 'a', onWarn: () => {},
      tiers: { tier: accounts.map(({ key }) => ({ provider: 'codex', account: key, model })) } })
    await settings.set('codex', { accounts: { a: { poolModels: [] } } })
    assert.equal((await route.resolveModel('codex', 'tier')).context?.contextWindow, 200)
    assert.equal((await route.resolveModel('codex', accountModelId('a', model))).context?.contextWindow, 100)
    assert.deepEqual((await route.listModels('codex')).map(row => row.id), [accountModelId('a', model), accountModelId('b', model), accountModelId('b', 'exclusive'), 'tier'])
    await settings.set('codex', {})
    raw.failAccount = 'a'
    const streamCalls = () => raw.calls.filter(call => call.startsWith('stream:'))
    await assert.rejects(consume(route, model), { code: 'RATE_LIMIT' })
    assert.deepEqual(streamCalls(), [`stream:a:${model}`])
    await consume(route, 'tier')
    assert.deepEqual(streamCalls(), [`stream:a:${model}`, `stream:a:${model}`, `stream:b:${model}`])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a timed-out discovery falls back to the account\'s last known catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-timeout-'))
  try {
    class Hanging extends Raw {
      known: string[] | undefined = ['m:/模型']
      override listOwnModels(provider: string, account?: string, signal?: AbortSignal) {
        if (account === undefined) return super.listOwnModels(provider, account)
        return new Promise<{ provider: string; id: string; name: string }[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      async lastKnownOwnModels(provider: string) { return this.known?.map(id => ({ provider, id, name: 'Model' })) }
    }
    const settings = new ProviderSettingsStore(join(dir, 'settings.json'))
    const raw = new Hanging()
    const route = new AccountPreferencesAdapter({ provider: 'codex', adapter: raw, settings, accounts: async () => [{ key: 'a', label: 'A' }], pool: () => undefined, discoveryTimeoutMs: 20 })
    const id = accountModelId('a', 'm:/模型')
    assert.deepEqual((await route.listModels('codex')).map(model => model.id), [id])
    await consume(route, id)
    assert.ok(raw.calls.includes('stream:a:m:/模型'))
    raw.known = undefined
    await assert.rejects(consume(route, id), { code: 'NO_ADAPTER' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
