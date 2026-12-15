import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

const url = new URL('../lib/index.js?independent-default', import.meta.url).href;
const hook = registerHooks({
  load(id, ctx, next) {
    const result = next(id, ctx);
    if (id === url) {
      result.source += '\nexport { AccountPreferencesAdapter, ProviderSettingsStore, accountModelId };';
    }
    return result;
  },
});
const { AccountPreferencesAdapter, ProviderSettingsStore, accountModelId } = await import(url);
hook.deregister();

function makeAdapter(accountsRef, store) {
  const calls = [];
  const raw = {
    providerInfo: () => ({ id: 'codex', name: 'ChatGPT' }),
    providerRetryPolicy: () => ({}),
    listOwnModels: async (_provider, account) => {
      if (account === 'b') return [{ id: 'gpt-5', name: 'GPT-5' }];
      return [{ id: 'gpt-5', name: 'GPT-5' }];
    },
    resolveOwnModel: async (provider, model, account) => ({ provider, id: model, name: model, account }),
    async *streamAccount(options, account) {
      calls.push(`${account}:${options.model}`);
      yield { type: 'text', text: `${account}:${options.model}` };
    },
  };
  const route = new AccountPreferencesAdapter({
    provider: 'codex',
    adapter: raw,
    settings: store,
    accounts: async () => accountsRef.current,
    pool: () => undefined,
  });
  return { route, calls };
}

test('independent entries default to hidden for 1 account and visible for 2+ accounts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'indep-default-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ProviderSettingsStore(join(dir, 'settings.json'));
  const accountsRef = { current: [{ key: 'a', label: 'A' }] };
  const { route, calls } = makeAdapter(accountsRef, store);

  // 1 account, unset -> only shared entry.
  assert.deepEqual((await route.listModels('codex')).map(m => m.id), ['gpt-5']);

  // 2 accounts, unset -> shared entry + both independent entries.
  accountsRef.current = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }];
  assert.deepEqual((await route.listModels('codex')).map(m => m.id), [
    'gpt-5',
    accountModelId('a', 'gpt-5'),
    accountModelId('b', 'gpt-5'),
  ]);

  // Independent entry routes directly to b.
  const chunks = [];
  for await (const chunk of route.stream({ provider: 'codex', model: accountModelId('b', 'gpt-5'), messages: [] })) {
    chunks.push(chunk.text);
  }
  assert.deepEqual(chunks, ['b:gpt-5']);
  assert.deepEqual(calls, ['b:gpt-5']);

  // Explicit false hides b's independent entry and rejects direct routing.
  await store.set('codex', { accounts: { b: { independentEntry: false } } });
  assert.deepEqual((await route.listModels('codex')).map(m => m.id), [
    'gpt-5',
    accountModelId('a', 'gpt-5'),
  ]);
  await assert.rejects(
    async () => {
      for await (const _ of route.stream({ provider: 'codex', model: accountModelId('b', 'gpt-5'), messages: [] })) {
        // unreachable
      }
    },
    /Account route unavailable/,
  );

  // 1 account with explicit true still shows independent entry.
  accountsRef.current = [{ key: 'a', label: 'A' }];
  await store.set('codex', { accounts: { a: { independentEntry: true } } });
  assert.deepEqual((await route.listModels('codex')).map(m => m.id), [
    'gpt-5',
    accountModelId('a', 'gpt-5'),
  ]);
});

test('bundled client renders per-provider pool routing policy and multi-account independent default', async () => {
  const js = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let factory;
  const jsx = (type, props) => ({ type, props });
  const react = {
    createElement: (type, props, ...children) => jsx(type, { ...props, children }),
    useEffect() {},
    useLayoutEffect() {},
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useMemo: f => f(),
    useCallback: f => f,
    useRef: current => ({ current }),
    useId: () => 'test-id',
    useSyncExternalStore: (_, get) => get(),
    memo: f => f,
    forwardRef: f => f,
  };
  const exported = js.replace(
    'exports.apply = apply;',
    'exports.ProviderAccountManager = ProviderAccountManager; exports.QuotaStrategySelect = QuotaStrategySelect;',
  );
  vm.runInNewContext(exported, {
    DOMException,
    localStorage: { getItem: () => null },
    window: { localStorage: { getItem: () => null }, __ModuleLoader__: { load: m => (factory = m.factory) } },
    Intl,
    URL,
    TextEncoder,
    TextDecoder,
  });
  const mod = factory(id => (id === 'react' ? react : id === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : {}));

  function* walk(node) {
    if (Array.isArray(node)) {
      for (const item of node) yield* walk(item);
    } else if (node && typeof node === 'object' && 'props' in node) {
      yield node;
      yield* walk(node.props?.children);
    }
  }

  // QuotaStrategySelect includes clear label and hint.
  const globalTree = mod.QuotaStrategySelect({ rpc: {}, t: k => k });
  const globalNodes = [...walk(globalTree)];
  const textOf = v => (Array.isArray(v) ? v.join('') : v);
  assert.ok(globalNodes.some(n => n.type === 'label' && textOf(n.props.children) === 'quotaLabel'));
  assert.ok(globalNodes.some(n => n.type === 'small' && textOf(n.props.children) === 'quotaHint'));

  // ProviderAccountManager defaults independentEntry checkbox to true for 2 accounts when unset.
  const twoAccountsState = {
    settings: { accounts: {} },
    quotaStrategyDefault: 'wait',
    accounts: [
      { key: 'a', label: 'A', models: [] },
      { key: 'b', label: 'B', models: [] },
    ],
  };
  let callIndex = 0;
  const twoReact = {
    ...react,
    useState: init => {
      callIndex += 1;
      // catalog state is the 5th useState in ProviderAccountManager; inject mock catalog safely via custom check on initial undefined
      const value = typeof init === 'function' ? init() : init;
      if (value === undefined && callIndex === 2) return [twoAccountsState, () => {}];
      if (value === true && callIndex === 4) return [false, () => {}];
      return [value, () => {}];
    },
  };
  vm.runInNewContext(exported, {
    DOMException,
    localStorage: { getItem: () => null },
    window: { localStorage: { getItem: () => null }, __ModuleLoader__: { load: m => (factory = m.factory) } },
    Intl,
    URL,
    TextEncoder,
    TextDecoder,
  });
  const mod2 = factory(id => (id === 'react' ? twoReact : id === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : {}));
  const managerTree = mod2.ProviderAccountManager({ provider: 'codex', name: 'ChatGPT', rpc: {}, t: k => k, onClose: () => {} });
  const managerNodes = [...walk(managerTree)];
  assert.ok(managerNodes.some(n => n.type === 'option' && n.props.value === '' && n.props.children === 'providerQuotaStrategyDefault'));
  const indepCheckboxes = managerNodes.filter(
    n => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked === true,
  );
  // 2 accounts × (poolEnabled default true + independentEntry default true + poolModels automatic true) = 6
  assert.equal(indepCheckboxes.length, 6);

  // 1 account defaults independentEntry to false (1 × (poolEnabled + poolModels automatic) = 2 checked, 1 unchecked).
  const oneAccountState = {
    settings: { accounts: {} },
    quotaStrategyDefault: 'wait',
    accounts: [{ key: 'a', label: 'A', models: [] }],
  };
  let oneIdx = 0;
  const oneReact = {
    ...react,
    useState: init => {
      oneIdx += 1;
      const value = typeof init === 'function' ? init() : init;
      if (value === undefined && oneIdx === 2) return [oneAccountState, () => {}];
      if (value === true && oneIdx === 4) return [false, () => {}];
      return [value, () => {}];
    },
  };
  vm.runInNewContext(exported, {
    DOMException,
    localStorage: { getItem: () => null },
    window: { localStorage: { getItem: () => null }, __ModuleLoader__: { load: m => (factory = m.factory) } },
    Intl,
    URL,
    TextEncoder,
    TextDecoder,
  });
  const mod3 = factory(id => (id === 'react' ? oneReact : id === 'react/jsx-runtime' ? { jsx, jsxs: jsx } : {}));
  const oneTree = mod3.ProviderAccountManager({ provider: 'codex', name: 'ChatGPT', rpc: {}, t: k => k, onClose: () => {} });
  const oneCheckboxes = [...walk(oneTree)].filter(n => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(oneCheckboxes.filter(n => n.props.checked === true).length, 2);
  assert.equal(oneCheckboxes.filter(n => n.props.checked === false).length, 1);
});
