import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const url = new URL('../lib/index.js?quota-settings', import.meta.url).href;
const hook = registerHooks({ load(id, ctx, next) {
  const result = next(id, ctx);
  if (id === url) result.source += '\nexport {ProviderSettingsStore, dispatch, SUBSCRIPTIONS_AUTH_ENDPOINTS};';
  return result;
} });
const { ProviderSettingsStore, dispatch, SUBSCRIPTIONS_AUTH_ENDPOINTS } = await import(url);
hook.deregister();

test('global quota preference overrides the profile and survives a reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-settings-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  let store = new ProviderSettingsStore(path);
  const rpc = (endpoint, payload = {}) => {
    assert.ok(SUBSCRIPTIONS_AUTH_ENDPOINTS.includes(endpoint));
    return dispatch(null, null, null, null, endpoint, payload, undefined, {
      getQuotaStrategy: () => store.getQuotaStrategy('manual'),
      setQuotaStrategy: value => store.setQuotaStrategy(value),
    });
  };
  assert.equal(store.getQuotaStrategy(), 'wait');
  assert.equal((await rpc('getQuotaStrategy')).value.strategy, 'manual');
  for (const strategy of ['auto', 'same-plan', 'manual', 'wait']) {
    const expected = { ok: true, value: { strategy } };
    const [result] = await Promise.all([rpc('setQuotaStrategy', { strategy }), store.set('codex', { displayName: 'Test' })]);
    assert.deepEqual(result, expected);
    store = new ProviderSettingsStore(path);
    assert.deepEqual(await rpc('getQuotaStrategy'), expected);
    assert.equal(store.get('codex').displayName, 'Test');
  }
  for (const strategy of [null, undefined, 'invalid', ['auto']]) {
    await assert.rejects(rpc('setQuotaStrategy', { strategy }), /Invalid quota strategy/);
  }
  assert.equal(new ProviderSettingsStore(path).getQuotaStrategy('manual'), 'wait');
});

test('per-provider quotaStrategy overrides global default and reverts when cleared', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-provider-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'settings.json');
  const store = new ProviderSettingsStore(path);
  await store.setQuotaStrategy('wait');
  await store.set('codex', { quotaStrategy: 'same-plan', displayName: 'Work Codex' });
  await store.set('grok', { quotaStrategy: 'auto' });

  const reloaded = new ProviderSettingsStore(path);
  assert.equal(reloaded.getQuotaStrategy('manual'), 'wait');
  assert.equal(reloaded.getQuotaStrategy('manual', 'codex'), 'same-plan');
  assert.equal(reloaded.getQuotaStrategy('manual', 'grok'), 'auto');
  assert.equal(reloaded.getQuotaStrategy('manual', 'claude'), 'wait');

  // Clearing per-provider override falls back to global default.
  await reloaded.set('codex', { displayName: 'Work Codex' });
  assert.equal(new ProviderSettingsStore(path).getQuotaStrategy('manual', 'codex'), 'wait');
  assert.throws(() => reloaded.set('codex', { quotaStrategy: 'invalid' }), /quotaStrategy/);
});
