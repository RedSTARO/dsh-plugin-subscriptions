import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const url = new URL('../lib/index.js?pool-entry-plan', import.meta.url).href;
const hook = registerHooks({
  load(id, ctx, next) {
    const result = next(id, ctx);
    if (id === url) {
      result.source += '\nexport { AccountPreferencesAdapter, PoolAdapter, PoolHealthRegistry, PoolUsageTracker, ProviderSettingsStore, LlmError, QUOTA_EXCEEDED_CODE, accountModelId, poolModelId, parsePoolModelId, servedModel, planOf, normalizePlanName, poolAccountPlans, poolAccountLabel, dispatch, SUBSCRIPTIONS_AUTH_ENDPOINTS };';
    }
    return result;
  },
});
const {
  AccountPreferencesAdapter,
  PoolAdapter,
  PoolHealthRegistry,
  PoolUsageTracker,
  ProviderSettingsStore,
  LlmError,
  QUOTA_EXCEEDED_CODE,
  accountModelId,
  poolModelId,
  parsePoolModelId,
  servedModel,
  planOf,
  normalizePlanName,
  poolAccountPlans,
  poolAccountLabel, dispatch, SUBSCRIPTIONS_AUTH_ENDPOINTS,
} = await import(url);
hook.deregister();

test('planOf and normalizePlanName extract antigravity, grok, codex, and claude plans', () => {
  assert.equal(planOf('antigravity', { plan: 'Antigravity Starter Quota' }), 'Antigravity Starter Quota');
  assert.equal(normalizePlanName('Antigravity Starter Quota'), 'antigravity starter quota');
  assert.equal(normalizePlanName('Antigravity Pro · 120 credits'), 'antigravity pro');
  assert.equal(normalizePlanName('unknown'), undefined);
  assert.equal(planOf('codex', { planType: 'plus' }), 'plus');
  assert.equal(planOf('claude', { subscriptionType: 'pro' }), 'pro');
  const fakeGrokJwt = `h.${Buffer.from(JSON.stringify({ tier: 3 })).toString('base64url')}.s`;
  assert.equal(planOf('grok', { accessToken: fakeGrokJwt }), 'X Premium');
});

test('antigravity same-plan switches to healthy sibling account when default account quota is 100%', async () => {
  const calls = [];
  const members = ['acct1', 'acct2'].map(account => ({
    provider: 'antigravity',
    account,
    model: 'gemini-4-hydrogen',
  }));
  const sessions = [
    {key: 'acct1', session: {}}, // older login without a tier
    {key: 'acct2', session: {plan: 'stale-tier'}},
  ];
  const usage = new PoolUsageTracker((_p, account) => async () => ({
    supported: true,
    plan: 'Antigravity Starter Quota',
    windows: [{
      kind: 'weekly',
      scope: 'Gemini Models',
      usedPercent: account === 'acct1' ? 100 : 39,
      resetsAt: Date.now() + 7 * 86400_000,
    }],
  }));
  const adapter = new PoolAdapter({
    usage,
    health: new PoolHealthRegistry(),
    strategy: 'quota_aware',
    switchMargin: 2,
    switchPolicy: () => 'same-plan',
    adapters: {
      antigravity: {
        async *streamAccount(_options, account) {
          calls.push(account);
          yield { type: 'text', text: `served-by-${account}` };
        },
      },
    },
    defaultAccount: async () => 'acct1',
    accountPlans: (provider, keys) => poolAccountPlans(provider, sessions, keys, usage),
    onWarn() {},
  });

  const step = await adapter.streamMembers(
    { model: 'gemini-4-hydrogen', sessionId: 's-anti', provider: 'antigravity', messages: [] },
    members,
  ).next();
  assert.equal(step.value.text, 'served-by-acct2');
  assert.deepEqual(calls, ['acct2']);
});

test('plan lookup bounds slow usage, ignores nonmembers and keeps unknown plans distinct', async () => {
  const accounts = ['a','b','c'].map(key => ({key, session: key === 'a' ? {plan: 'Starter'} : {}}));
  const queried = [];
  const usage = {async snapshotFor(_provider, key) {
    queried.push(key);
    if (key === 'b') throw new Error('unavailable');
    return new Promise(resolve => setTimeout(() => resolve({plan: 'Pro'}), 35));
  }};
  const plans = await poolAccountPlans('antigravity', accounts, new Set(['a', 'b']), usage, 5);
  assert.deepEqual(queried, ['a','b']);
  assert.deepEqual([...plans], [['a','starter'], ['b',undefined]]);
});

test('pool entry follows membership independently of switching policy and account entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProviderSettingsStore(join(dir, 'settings.json'));
  const calls = [];
  let policy = 'wait';

  const raw = {
    providerInfo: () => ({ id: 'antigravity', name: 'Google Antigravity' }),
    providerRetryPolicy: () => ({}),
    listOwnModels: async () => [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    resolveOwnModel: async (provider, model, account) => ({ provider, id: model, name: 'Gemini 4 Hydrogen', account }),
    async *streamAccount(options, account) {
      calls.push(`${account}:${options.model}`);
      yield { type: 'text', text: `${account}:${options.model}` };
    },
  };

  let route;
  const usage = new PoolUsageTracker((_p, account) => async () => ({
    supported: true,
    plan: 'Antigravity Starter Quota',
    windows: [{
      kind: 'weekly',
      scope: 'Gemini Models',
      usedPercent: account === 'acct1' ? 100 : 20,
      resetsAt: Date.now() + 60_000,
    }],
  }));
  const pool = new PoolAdapter({
    usage,
    health: new PoolHealthRegistry(),
    strategy: 'quota_aware',
    switchMargin: 2,
    switchPolicy: () => policy,
    adapters: { antigravity: {
      providerInfo: raw.providerInfo,
      providerRetryPolicy: raw.providerRetryPolicy,
      listOwnModels: raw.listOwnModels,
      resolveOwnModel: (p, m, a) => route.poolMember().resolveOwnModel(p, m, a),
      streamAccount: (opts, a) => route.poolMember().streamAccount(opts, a),
    } },
    defaultAccount: async () => 'acct1',
    accountPlans: async () => new Map([['acct1', 'antigravity starter quota'], ['acct2', 'antigravity starter quota']]),
    families: async () => new Map([
      ['antigravity/gemini-4-hydrogen', {
        name: 'Gemini 4 Hydrogen',
        members: [
          { provider: 'antigravity', account: 'acct1', model: 'gemini-4-hydrogen' },
          { provider: 'antigravity', account: 'acct2', model: 'gemini-4-hydrogen' },
        ],
      }],
    ]),
    tiers: {},
    onWarn() {},
  });

  route = new AccountPreferencesAdapter({
    provider: 'antigravity',
    adapter: raw,
    settings: store,
    accounts: async () => [
      { key: 'acct1', label: 'acct1@example.com' },
      { key: 'acct2', label: 'acct2@example.com' },
    ],
    pool: () => pool,
    poolEnabled: true,
  });

  assert.equal(route.providerInfo('antigravity').name, '账号池 · Google Antigravity');
  for (policy of ['wait', 'manual', 'auto']) {
    const ids = (await route.listModels('antigravity')).map(m => m.id);
    assert.deepEqual(ids, [
      'gemini-4-hydrogen',
      accountModelId('acct1', 'gemini-4-hydrogen'),
      accountModelId('acct2', 'gemini-4-hydrogen'),
    ]);
  }

  // Only the native route is listed. Old saved aliases remain resolvable.
  policy = 'same-plan';
  const poolModels = await route.listModels('antigravity');
  assert.equal(poolModels.some(m => m.id.startsWith('~pool:')), false);
  const poolRow = poolModels.find(m => m.id === 'gemini-4-hydrogen');
  assert.ok(poolRow);
  assert.equal(poolRow.name, 'Gemini 4 Hydrogen');
  assert.equal(parsePoolModelId(poolRow.id), undefined);
  assert.equal(servedModel(poolRow.id), 'gemini-4-hydrogen');

  // One member is still a pool. Removing the last eligible model hides it.
  await store.set('antigravity', { accounts: { acct2: { poolEnabled: false } } });
  const reducedIds = (await route.listModels('antigravity')).map(m => m.id);
  assert.equal(reducedIds.includes(poolRow.id), true);
  await store.set('antigravity', { accounts: { acct1: { poolModels: [] }, acct2: { poolEnabled: false } } });
  assert.equal((await route.listModels('antigravity')).some(m => m.id === poolRow.id), false);

  // Native routing switches to the healthy member without changing the model id.
  await store.set('antigravity', { accounts: {} });
  const legacy = await route.prepareCall('antigravity', poolModelId(poolRow.id));
  assert.equal(legacy.model.id, poolModelId(poolRow.id));
  const prepared = await route.prepareCall('antigravity', poolRow.id);
  const session = { account: 'second@example.com' };
  const tokens = new Map([['antigravity', { list: async () => [{ key: 'acct2', session }] }]]);
  const lookup = (overrides = {}) => dispatch(null, null, null, null, 'poolAccount', {
    provider: 'antigravity', model: poolRow.id, sessionId: 's-pool', ...overrides,
  }, undefined, { poolAccount: (...args) => poolAccountLabel(pool, tokens, store, ...args) });
  assert.ok(SUBSCRIPTIONS_AUTH_ENDPOINTS.includes('poolAccount'));
  assert.deepEqual(await lookup(), { ok: true, value: { label: null } });
  assert.equal(prepared.model.id, poolRow.id);
  assert.equal(prepared.model.name, 'Gemini 4 Hydrogen');
  const chunks = [];
  for await (const chunk of prepared.stream({ provider: 'antigravity', model: poolRow.id, sessionId: 's-pool', messages: [] })) {
    chunks.push(chunk.text);
  }
  assert.deepEqual(chunks, ['acct2:gemini-4-hydrogen']);
  assert.deepEqual(calls, ['acct2:gemini-4-hydrogen']);
  assert.deepEqual(await lookup(), { ok: true, value: { label: 'second@example.com' } });
  for (const other of [{ provider: 'codex' }, { sessionId: 'other' }, { model: 'different' }, { model: accountModelId('acct2', poolRow.id) }]) {
    assert.equal((await lookup(other)).value.label, null);
  }
  await assert.rejects(lookup({ provider: 'invalid' }), /provider/);
  await assert.rejects(lookup({ sessionId: '' }), /sessionId/);
  session.account = 'opaque-account-id';
  assert.equal((await lookup()).value.label, null);
  await store.set('antigravity', { accounts: { acct2: { alias: 'Second' } } });
  assert.equal((await lookup()).value.label, 'Second');
  tokens.clear();
  assert.equal((await lookup()).value.label, null);
});
