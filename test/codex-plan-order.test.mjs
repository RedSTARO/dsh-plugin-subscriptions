import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Test the packaged Host entry with synthetic usage and streams, never real accounts.
const url = new URL('../lib/index.js?codex-plan-order', import.meta.url).href;
const hook = registerHooks({ load(id, ctx, next) {
  const result = next(id, ctx);
  if (id === url) result.source += '\nexport { PoolAdapter, PoolHealthRegistry, PoolUsageTracker, LlmError, poolAccountPlans, httpLlmError, codexRateLimitReset, fetchCodexUsage, CodexAdapter, AccountPreferencesAdapter, accountModelId };';
  return result;
} });
const { PoolAdapter, PoolHealthRegistry, PoolUsageTracker, LlmError, poolAccountPlans,
  httpLlmError, codexRateLimitReset, fetchCodexUsage, CodexAdapter, AccountPreferencesAdapter, accountModelId } = await import(url);
hook.deregister();

const fiveHours = 5 * 60 * 60 * 1000;
function fixture(accounts, {strategy = 'quota_aware', stream, provider = 'codex'} = {}) {
  const members = Object.keys(accounts).map(account => ({provider, account, model: 'm'}));
  const sessions = members.map(({account}) => ({key: account, session: {planType: accounts[account].login}}));
  const polls = [], calls = [];
  const usage = new PoolUsageTracker((_provider, key) => async () => {
    polls.push(key);
    const a = accounts[key];
    if (a.offline) throw Error('usage unavailable');
    return fetchCodexUsage({}, async () => Response.json({
      plan_type: a.plan,
      rate_limit: {
        primary_window: {used_percent: a.used ?? 0, limit_window_seconds: 18000, reset_after_seconds: a.resetSeconds ?? 18000},
        secondary_window: {used_percent: a.weekly ?? 0, limit_window_seconds: 604800, reset_after_seconds: 604800},
      },
      credits: a.credits,
    }));
  });
  const pool = new PoolAdapter({
    health: new PoolHealthRegistry(), usage, strategy, switchMargin: 2, switchPolicy: () => 'auto',
    accountPlans: (p, keys, {loginOnly} = {}) => poolAccountPlans(p, sessions, keys, loginOnly ? undefined : usage),
    onWarn() {},
    adapters: { [provider]: { async *streamAccount(options, account) {
      calls.push(account);
      if (stream) yield* stream(account);
      else yield {type: 'text', text: account};
    } } },
  });
  const options = {model: 'm', sessionId: 'same-session', provider, messages: []};
  const run = () => Array.fromAsync(pool.streamMembers(options, members));
  return {run, calls, polls, usage, members, pool};
}

for (const strategy of ['priority', 'quota_aware', 'quota_normalized']) {
  test(`${strategy}: spend included Plus, Pro Lite, Pro, then other plans; return after reset`, async () => {
    const accounts = {
      a: {plan: 'enterprise'}, b: {plan: 'pro'}, c: {plan: 'Pro_Lite', login: 'pro', used: 98},
      d: {plan: 'ChatGPT Plus', used: 99},
    };
    const {run, calls, usage} = fixture(accounts, {strategy});
    await run();
    for (const key of ['d', 'c', 'b']) {
      accounts[key].used = 100;
      usage.invalidate('codex', key);
      await run();
    }
    accounts.d.used = 99;
    usage.invalidate('codex', 'd');
    await run();
    assert.deepEqual(calls, ['d', 'c', 'b', 'a', 'd']);
  });

  test(`${strategy}: a Plus using credits never displaces included Pro quota`, async () => {
    const accounts = {
      a: {plan: 'plus', weekly: 100, credits: {has_credits: true, balance: '10'}},
      b: {plan: 'prolite', used: 100}, c: {plan: 'pro', used: 99},
    };
    const {run, calls, usage} = fixture(accounts, {strategy});
    await run();
    accounts.c.used = 100;
    usage.invalidate('codex', 'c');
    await run();
    accounts.c.used = 98;
    usage.invalidate('codex', 'c');
    await run();
    assert.deepEqual(calls, ['c', 'a', 'c']);
  });
}

test('5h HTTP 429 and a leading usage + failure continue on the next tier before DSH waits', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 5, 1)});
  let overLimit = true;
  const {run, calls, polls} = fixture({a: {login: 'pro'}, b: {login: 'Pro-Lite'}, c: {plan: 'plus'}}, {
    async *stream(account) {
      if (overLimit && account === 'c') {
        const error = {type: 'usage_limit_reached', resets_in_seconds: 18000};
        throw await httpLlmError(Response.json({error}, {status: 429}), 'codex API', {rateLimitReset: codexRateLimitReset});
      }
      if (overLimit && account === 'b') {
        yield {type: 'usage', usage: {inputTokens: 2}};
        yield {type: 'finish', reason: {kind: 'error', failure: {message: 'limit', code: 'RATE_LIMIT', providerRetryAfterMs: fiveHours}}};
        return;
      }
      yield {type: 'text', text: account};
    },
  });
  assert.deepEqual(await run(), [{type: 'text', text: 'a'}]);
  await run();
  assert.deepEqual(calls, ['c', 'b', 'a', 'a']);
  assert.deepEqual(polls, ['a', 'b', 'c']);
  t.mock.timers.tick(fiveHours + 3000);
  overLimit = false;
  await run();
  assert.equal(calls.at(-1), 'c');
});

test('a reported reset inside the cache TTL rechecks Plus before using sticky Pro Lite', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 5, 1)});
  const accounts = {a: {plan: 'pro'}, b: {plan: 'ChatGPT Pro Lite · 100 credits'}, c: {plan: 'plus', used: 100, resetSeconds: 30}};
  const {run, polls, calls} = fixture(accounts);
  await run();
  t.mock.timers.tick(31_000);
  accounts.c.used = 0;
  await run();
  await run();
  assert.deepEqual(calls, ['b', 'c', 'c']);
  assert.deepEqual(polls, ['a', 'b', 'c', 'c']);
});

test('a failed reset check does not reactivate blocked Plus or bypass the negative cache', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 5, 1)});
  const accounts = {a: {plan: 'plus', used: 100, resetSeconds: 30}, b: {plan: 'pro'}};
  const {run, calls, polls} = fixture(accounts);
  await run();
  t.mock.timers.tick(31_000);
  accounts.a.offline = true;
  await run();
  await run();
  assert.deepEqual(calls, ['b', 'b', 'b']);
  assert.deepEqual(polls, ['a', 'b', 'a']);
});

test('same-plan scoring and stickiness compare Plus peers, not a higher-urgency Pro', async () => {
  const accounts = {a: {plan: 'plus', used: 88}, b: {plan: 'plus', used: 82}, c: {plan: 'pro'}};
  const {run, calls, usage} = fixture(accounts);
  await run();
  accounts.a.used = 75;
  usage.invalidate('codex', 'a');
  await run();
  accounts.a.used = 10;
  usage.invalidate('codex', 'a');
  await run();
  assert.deepEqual(calls, ['b', 'b', 'a']);
});

test('usage outage uses login plan; unknown plans stay eligible as fallbacks', async () => {
  const {run, calls} = fixture({a: {}, b: {plan: 'pro'}, c: {login: 'ProLite', offline: true}, d: {login: 'plus', offline: true}}, {
    async *stream(account) {
      if (account !== 'a') throw new LlmError('limit', 'RATE_LIMIT', {providerRetryAfterMs: fiveHours});
      yield {type: 'text', text: 'fallback'};
    },
  });
  await run();
  assert.deepEqual(calls, ['d', 'c', 'b', 'a']);
});

test('all rate-limited: wait only after trying each account, with the earliest reset', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 5, 1)});
  const {run, calls} = fixture({a: {plan: 'pro'}, b: {plan: 'plus'}}, {
    async *stream(account) {
      throw new LlmError('limit', 'RATE_LIMIT', {providerRetryAfterMs: account === 'a' ? 60_000 : fiveHours});
    },
  });
  for (let i = 0; i < 2; i++) await assert.rejects(run(), error => {
    assert.equal(error.code, 'RATE_LIMIT');
    assert.equal(error.failure.providerRetryAfterMs, 60_000);
    return true;
  });
  assert.deepEqual(calls, ['b', 'a']);
});

test('all preflight windows exhausted: no inference without included quota or known credits', async () => {
  const {run, calls} = fixture({a: {plan: 'plus', used: 100}, b: {plan: 'prolite', weekly: 100}, c: {plan: 'pro', used: 100}});
  await assert.rejects(run(), {code: 'QUOTA'});
  assert.deepEqual(calls, []);
});

test('Codex SSE usage_limit_reached preserves the disclosed five-hour cooldown', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.UTC(2026, 5, 1)});
  const adapter = new CodexAdapter({tokens: {session: async () => ({})}, streamIdleTimeoutMs: 5000});
  const event = {type: 'error', error: {type: 'usage_limit_reached', resets_in_seconds: 18000}};
  adapter.request = async () => new Response(`data: ${JSON.stringify(event)}\n\n`);
  const {run, calls} = fixture({a: {plan: 'plus'}, b: {plan: 'pro'}}, {
    async *stream(account) {
      if (account === 'a') yield* adapter.streamAccount({messages: [], model: 'm'}, account);
      else yield {type: 'text', text: account};
    },
  });
  await run();
  t.mock.timers.tick(fiveHours - 1000);
  await run();
  assert.deepEqual(calls, ['a', 'b', 'b']);
});

for (const failure of ['throw', 'finish', 'sse']) {
  test(`late ${failure} limit: no spliced content; the next DSH attempt can use Pro Lite`, async () => {
    const {run, calls} = fixture({a: {plan: 'plus'}, b: {plan: 'pro'}, c: {plan: 'prolite'}}, {
      async *stream(account) {
        if (account !== 'a') {
          yield {type: 'text', text: account};
          return;
        }
        if (failure === 'sse') {
          const adapter = new CodexAdapter({tokens: {session: async () => ({})}, streamIdleTimeoutMs: 5000});
          const events = [
            {type: 'response.output_text.delta', delta: 'partial'},
            {type: 'response.failed', response: {error: {code: 'rate_limit_exceeded', headers: {'retry-after': '18000'}}}},
          ];
          adapter.request = async () => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
          yield* adapter.streamAccount({messages: [], model: 'm'}, account);
          return;
        }
        yield {type: 'text', text: 'partial'};
        const error = new LlmError('limit', 'RATE_LIMIT', {status: 429, providerRetryAfterMs: fiveHours});
        if (failure === 'throw') throw error;
        yield {type: 'finish', reason: {kind: 'error', failure: error.failure}};
      },
    });
    const outcome = await run().then(chunks => chunks.at(-1).reason.failure, error => error.failure);
    assert.equal(outcome.code, 'RATE_LIMIT');
    assert.equal(outcome.providerRetryAfterMs, undefined);
    if (failure !== 'sse') assert.equal(outcome.status, 429);
    assert.deepEqual(calls, ['a']);
    assert.deepEqual(await run(), [{type: 'text', text: 'c'}]);
    assert.deepEqual(calls, ['a', 'c']);
  });
}

test('late 429 keeps the original wait when the only alternative is already exhausted', async () => {
  const {run, calls} = fixture({a: {plan: 'plus'}, b: {plan: 'pro', used: 100}}, {
    async *stream() {
      yield {type: 'text', text: 'partial'};
      throw new LlmError('limit', 'RATE_LIMIT', {providerRetryAfterMs: fiveHours});
    },
  });
  await assert.rejects(run(), error => error.failure.providerRetryAfterMs === fiveHours);
  assert.deepEqual(calls, ['a']);
});

test('shared prepared calls respect account/model exclusions and never rebind independent entries', async () => {
  const {pool, members, polls, calls} = fixture({a: {plan: 'plus'}, b: {plan: 'plus'}, c: {plan: 'pro'}, d: {plan: 'prolite'}});
  const accounts = {a: {poolEnabled: false}, b: {poolModels: ['other']}};
  const route = new AccountPreferencesAdapter({
    provider: 'codex', pool: () => pool, poolEnabled: true,
    accounts: async () => members.map(m => ({key: m.account, label: m.account})),
    settings: {get: () => ({accounts}), modelName: (_p, _id, name) => name},
    adapter: {
      ...pool.options.adapters.codex,
      listOwnModels: async () => [{id: 'm'}],
      resolveOwnModel: async (provider, id) => ({provider, id, name: id}),
    },
  });
  pool.options.adapters.codex = route.poolMember();
  pool.options.tiers = {};
  pool.options.families = async () => new Map([['codex/m', {members}]]);
  for (const model of ['m', accountModelId('a', 'm')]) {
    const prepared = await route.prepareCall('codex', model);
    await Array.fromAsync(prepared.stream({model, provider: 'codex', sessionId: 's', messages: []}));
  }
  assert.deepEqual(polls, ['c', 'd']);
  assert.deepEqual(calls, ['d', 'a']);
  assert.equal(pool.lastPoolAccount('s', 'codex', 'm'), 'd');
});

test('cross-model fallbacks do not change order based on plan', async () => {
  const {run, calls, members} = fixture({a: {plan: 'pro'}, b: {plan: 'plus'}}, {strategy: 'priority'});
  members[1].model = 'other';
  await run();
  assert.deepEqual(calls, ['a']);
});

test('non-Codex auto pools do not acquire a ChatGPT tier order', async () => {
  const {run, calls} = fixture({a: {plan: 'pro'}, b: {plan: 'plus'}}, {provider: 'claude', strategy: 'priority'});
  await run();
  assert.deepEqual(calls, ['a']);
});
