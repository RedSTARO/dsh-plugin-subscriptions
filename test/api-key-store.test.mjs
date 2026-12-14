import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultApiModelIds, MAX_API_CATALOG_MODELS } from '../lib/api-key-catalog.js';
import { API_KEY_RPC_PREFIX, ApiKeyStore, installApiKeyRpc } from '../lib/api-key-store.js';

const SECRET = 'sk-fake-0123456789';
const ROTATED = 'sk-fake-9876543210';

class FakeCredentials {
    record;
    readCount = 0;
    writeCount = 0;
    #queue = Promise.resolve();

    async readRecord(key) {
        assert.equal(key, 'dsh-plugin-subscriptions/api-keys');
        this.readCount++;
        return structuredClone(this.record);
    }

    modifyRecord(key, mutate) {
        assert.equal(key, 'dsh-plugin-subscriptions/api-keys');
        const write = this.#queue.then(async () => {
            const replacement = await mutate(structuredClone(this.record));
            if (replacement !== undefined) {
                this.record = structuredClone(replacement);
                this.writeCount++;
            }
            return structuredClone(this.record);
        });
        this.#queue = write.catch(() => {});
        return write;
    }
}

function harness({ credentials = new FakeCredentials(), fetchFn = async () => assert.fail('unexpected fetch') } = {}) {
    const routes = new Map();
    const cleanup = [];
    const ctx = {
        connection: { fetch: { register(route) {
            assert.match(route.path, /^\/api\/subscriptions-api-keys\.[a-z]+$/);
            assert.deepEqual(route.methods, ['POST']);
            assert.equal(route.requestBody, 'buffered');
            assert.ok(!routes.has(route.path));
            routes.set(route.path, route);
            return async () => { routes.delete(route.path); };
        } } },
        inject(keys, setup) {
            assert.deepEqual(keys, ['connection']);
            setup(this);
        },
        effect(setup) { cleanup.push(setup()); },
    };
    const store = new ApiKeyStore(credentials);
    installApiKeyRpc(ctx, store, { fetchFn });
    return {
        store, credentials, routes,
        async call(action, payload, signal) {
            const method = `${API_KEY_RPC_PREFIX}${action}`;
            const path = `/api/${method}`;
            const rpcId = 'test-request-1';
            const response = await routes.get(path).fetch(new Request(`http://localhost${path}`, {
                method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, signal,
                body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
            }));
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const envelope = await response.json();
            assert.deepEqual(Object.keys(envelope), ['type', 'rpcId', 'result']);
            assert.equal(envelope.type, 'server-response');
            assert.equal(envelope.rpcId, rpcId);
            return envelope.result;
        },
        async dispose() { await Promise.all(cleanup.map(dispose => dispose())); assert.equal(routes.size, 0); },
    };
}

function input(overrides = {}) {
    return { provider: 'openai', label: 'Work', models: [], apiKey: SECRET, ...overrides };
}

async function success(reply) {
    const result = await reply;
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
}

async function error(reply, code, ...secrets) {
    const result = await reply;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.deepEqual(result.error.details, {});
    for (const secret of [SECRET, ROTATED, ...secrets]) assert.ok(!JSON.stringify(result).includes(secret));
}

test('registers only exact POST routes and rejects malformed or mismatched RPC before credential access', async () => {
    const host = harness();
    assert.deepEqual([...host.routes.keys()].sort(), ['balance', 'default', 'discover', 'list', 'remove', 'save'].map(
        action => `/api/${API_KEY_RPC_PREFIX}${action}`,
    ));
    for (const suffix of ['', '.extra', '/', '/other', '%2F']) {
        if (suffix) assert.equal(host.routes.has(`/api/${API_KEY_RPC_PREFIX}list${suffix}`), false);
    }
    const savePath = `/api/${API_KEY_RPC_PREFIX}save`;
    const route = host.routes.get(savePath);
    const envelope = { type: 'client-request', rpcId: SECRET, method: `${API_KEY_RPC_PREFIX}save`, payload: input() };
    for (const [type, body, status] of [
        ['text/plain', JSON.stringify(envelope), 415],
        ['application/json', `{ ${SECRET}`, 400],
        ['application/json', JSON.stringify({ ...envelope, method: `${API_KEY_RPC_PREFIX}list` }), 400],
        ['application/json', JSON.stringify({ ...envelope, type: 'other' }), 400],
        ['application/json', JSON.stringify({ ...envelope, payload: undefined }), 400],
    ]) {
        const response = await route.fetch(new Request(`http://localhost${savePath}`, {
            method: 'POST', headers: { 'content-type': type }, body,
        }));
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.ok(!(await response.text()).includes(SECRET));
    }
    assert.equal(host.credentials.readCount, 0);
    assert.equal(host.credentials.writeCount, 0);
    await host.dispose();
});

test('uses one versioned credential grant and returns only public views', async () => {
    const host = harness();
    assert.deepEqual(await success(host.call('list', {})), { accounts: [] });
    const value = await success(host.call('save', input({ label: ' Work ', models: ['gpt-5', 'gpt-5'] })));
    const [{ id }] = value.accounts;
    assert.deepEqual(value, { accounts: [{
        id, provider: 'openai', label: 'Work', baseURL: 'https://api.openai.com/v1', wire: 'responses',
        models: ['gpt-5'], speedTiers: { fast: 'fast', ultrafast: 'ultrafast' }, isDefault: true,
        modelCandidates: ['gpt-5', ...defaultApiModelIds('openai')],
    }] });
    assert.deepEqual(value, await success(host.call('list', {})));
    assert.ok(!JSON.stringify(value).includes(SECRET));
    assert.equal(host.credentials.record.kind, 'grant');
    assert.equal(host.credentials.writeCount, 1);
    const privateView = await host.store.read();
    const [{ replayId }] = privateView.accounts;
    assert.match(replayId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(privateView, {
        accounts: [{ id, provider: 'openai', label: 'Work', apiKey: SECRET, replayId,
            baseURL: 'https://api.openai.com/v1', wire: 'responses', models: ['gpt-5'], speedTiers: { fast: 'fast', ultrafast: 'ultrafast' } }],
        defaults: { openai: id },
    });
    privateView.accounts[0].apiKey = 'overwritten-only-in-caller';
    assert.equal((await host.store.read()).accounts[0].apiKey, SECRET);
});

test('saves discovery and whitelist separately from model IDs, keeping legacy dispatch history private', async () => {
    const host = harness();
    const old = [{ id: 'model-from-earlier-catalog', name: 'Earlier model' }];
    const next = [{ id: 'model-from-new-catalog', name: ' New model ' }, { id: 'model-from-new-catalog' }];
    const first = (await success(host.call('save', input({ catalog: old, visibleModels: ['model-from-earlier-catalog'] })))).accounts[0];
    assert.deepEqual(first.catalog, old);
    assert.deepEqual(first.visibleModels, ['model-from-earlier-catalog']);
    assert.deepEqual(first.modelCandidates, ['model-from-earlier-catalog', ...defaultApiModelIds('openai')]);
    const { apiKey, ...edit } = input({ id: first.id });
    const revised = (await success(host.call('save', { ...edit, catalog: next, visibleModels: [] }))).accounts[0];
    assert.deepEqual(revised.catalog, [{ id: 'model-from-new-catalog', name: 'New model' }]);
    assert.deepEqual(revised.visibleModels, []);
    assert.ok((await host.store.read()).accounts[0].knownModels.includes('model-from-earlier-catalog'));
    assert.ok(!Object.hasOwn(revised, 'knownModels'));
    assert.ok(!Object.hasOwn(revised, 'apiKey'));
    const unchanged = (await success(host.call('save', edit))).accounts[0];
    assert.deepEqual(unchanged.visibleModels, []);
    assert.deepEqual(unchanged.catalog, revised.catalog);
    const reset = (await success(host.call('save', { ...edit, visibleModels: null }))).accounts[0];
    assert.equal(reset.visibleModels, undefined);
    const rotated = (await success(host.call('save', { ...edit, apiKey: ROTATED }))).accounts[0];
    assert.equal(rotated.catalog, undefined);
    assert.ok((await host.store.read()).accounts[0].knownModels.includes('model-from-new-catalog'));
    const moved = (await success(host.call('save', { ...edit, baseURL: 'https://gateway.example/v1', apiKey: ROTATED }))).accounts[0];
    assert.equal(moved.catalog, undefined);
    assert.equal((await host.store.read()).accounts[0].knownModels, undefined);
});

test('rejects invalid and secret-bearing catalog/allowlist entries and bounds list size', async () => {
    const host = harness();
    for (const override of [
        { catalog: [{ id: 'bad id' }] }, { catalog: [{ id: '~account:x' }] },
        { catalog: [{ id: 'm', name: 'unsafe\u202Etext' }] }, { catalog: [{ id: 'm', metadata: SECRET }] },
        { catalog: [{ id: SECRET }] }, { catalog: [{ id: 'm', name: `echo ${SECRET}` }] },
        { visibleModels: [SECRET] }, { visibleModels: '~speed:bad' },
        { catalog: Array.from({ length: MAX_API_CATALOG_MODELS + 1 }, (_, i) => ({ id: `model-${i}` })) },
        { visibleModels: Array.from({ length: MAX_API_CATALOG_MODELS + 1 }, (_, i) => `model-${i}`) },
    ]) await error(host.call('save', input(override)), 'bad-request');
    assert.equal(host.credentials.writeCount, 0);
    const visibleModels = Array.from({ length: MAX_API_CATALOG_MODELS }, (_, i) => `m-${i}`);
    assert.deepEqual((await success(host.call('save', input({ visibleModels })))).accounts[0].visibleModels, visibleModels);
});

test('discovers on explicit owner requests without writes; never implicitly sends saved keys to a different origin', async () => {
    const calls = [];
    const host = harness({ fetchFn: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ data: [{ id: 'gateway-model', name: 'Gateway model' }, { id: SECRET }, { id: 'safe-id', name: ROTATED }] });
    } });
    await error(host.call('discover', { provider: 'openai' }), 'key-required');
    await error(host.call('discover', { provider: 'openai', apiKey: SECRET, baseURL: `https://gateway.example/v1/${SECRET}` }), 'bad-request');
    const saved = (await success(host.call('save', input()))).accounts[0];
    assert.deepEqual(calls, []);
    await success(host.call('list', {}));
    assert.deepEqual(calls, []);
    await error(host.call('discover', { id: saved.id, provider: 'openai', baseURL: 'https://gateway.example/v1' }), 'key-required');
    await error(host.call('discover', { id: saved.id, provider: 'deepseek' }), 'bad-request');
    await error(host.call('discover', { provider: 'openai', apiKey: ROTATED, baseURL: `https://gateway.example/v1/${SECRET.replace('s', '%73')}` }), 'bad-request');
    assert.deepEqual(calls, []);
    assert.deepEqual(await success(host.call('discover', { id: saved.id, provider: 'openai', baseURL: 'https://gateway.example/v1/', apiKey: ROTATED })), {
        models: [{ id: 'gateway-model', name: 'Gateway model' }, { id: 'safe-id' }], truncated: false,
    });
    await success(host.call('discover', { id: saved.id, provider: 'openai' }));
    assert.deepEqual(calls.map(({ url, init }) => [url, init.method, init.redirect, init.headers.authorization]), [
        ['https://gateway.example/v1/models', 'GET', 'error', `Bearer ${ROTATED}`],
        ['https://api.openai.com/v1/models', 'GET', 'error', `Bearer ${SECRET}`],
    ]);
    assert.equal(host.credentials.writeCount, 1);
    assert.equal((await host.store.list()).accounts[0].catalog, undefined);
});

test('concurrent saves from two stores keep records and first defaults; removal repairs only the affected default', async () => {
    const credentials = new FakeCredentials();
    const host = harness({ credentials });
    const another = new ApiKeyStore(credentials);
    await Promise.all([
        host.store.save(input({ label: 'First' })),
        another.save(input({ label: 'Second' })),
        another.save(input({ label: 'Third' })),
        host.store.save(input({ provider: 'claude', label: 'Claude' })),
    ]);
    assert.equal(credentials.readCount, 0);
    assert.equal(credentials.writeCount, 4);
    let { accounts } = await success(host.call('list', {}));
    assert.deepEqual(accounts.map(account => account.label), ['First', 'Second', 'Third', 'Claude']);
    const [first, second, third, claude] = accounts;
    assert.deepEqual(accounts.filter(account => account.isDefault).map(account => account.id), [first.id, claude.id]);
    ({ accounts } = await success(host.call('default', { id: second.id })));
    assert.deepEqual(accounts.filter(account => account.isDefault).map(account => account.id), [second.id, claude.id]);
    ({ accounts } = await success(host.call('remove', { id: second.id })));
    assert.deepEqual(accounts.map(account => account.id), [first.id, third.id, claude.id]);
    assert.deepEqual(accounts.filter(account => account.isDefault).map(account => account.id), [first.id, claude.id]);
    await success(host.call('remove', { id: claude.id }));
    assert.deepEqual((await host.store.read()).defaults, { openai: first.id });
    await error(host.call('default', { id: second.id }), 'not-found');
});

test('edits preserve omitted keys only within the same origin; explicit re-entry, key rotation and speed disabling work', async () => {
    const host = harness();
    const saved = await success(host.call('save', input({ baseURL: 'https://GATEWAY.example:443/v1///',
        wire: 'chat-completions', speedTiers: { fast: ' gateway-tier ' } })));
    const [account] = saved.accounts;
    const { id } = account;
    assert.equal(account.baseURL, 'https://gateway.example/v1');
    assert.deepEqual(account.speedTiers, { fast: ' gateway-tier ', ultrafast: '' });
    const { apiKey, ...edit } = input({ id, label: 'Changed', baseURL: 'https://gateway.example/test' });
    let updated = await success(host.call('save', edit));
    assert.equal(updated.accounts[0].wire, 'chat-completions');
    assert.deepEqual(updated.accounts[0].speedTiers, { fast: ' gateway-tier ', ultrafast: '' });
    assert.equal((await host.store.read()).accounts[0].apiKey, apiKey);
    await error(host.call('save', { ...edit, baseURL: 'https://gateway.example:444/v1' }), 'key-required');
    await error(host.call('save', { ...edit, baseURL: '' }), 'key-required');
    await error(host.call('save', { ...edit, provider: 'claude' }), 'bad-request');
    updated = await success(host.call('save', { ...edit, baseURL: '', apiKey, speedTiers: { fast: '' } }));
    assert.equal(updated.accounts[0].baseURL, 'https://api.openai.com/v1');
    assert.deepEqual(updated.accounts[0].speedTiers, { fast: '', ultrafast: 'ultrafast' });
    delete edit.baseURL;
    await success(host.call('save', { ...edit, apiKey: ROTATED }));
    const [privateRecord] = (await host.store.read()).accounts;
    assert.equal(privateRecord.apiKey, ROTATED);
    assert.equal(privateRecord.baseURL, 'https://api.openai.com/v1');
});

test('strips trailing path slash, expands official roots and permits only HTTPS or loopback HTTP', async () => {
    const host = harness();
    for (const [baseURL, expected] of [
        ['https://api.openai.com/', 'https://api.openai.com/v1'], ['https://api.openai.com/v1/', 'https://api.openai.com/v1'],
        ['https://gateway.example/', 'https://gateway.example'], ['http://127.15.2.1:8010/', 'http://127.15.2.1:8010'],
        ['http://localhost:8010/a/', 'http://localhost:8010/a'], ['http://[::1]:8010/', 'http://[::1]:8010'],
    ]) {
        const saved = await success(host.call('save', input({ baseURL })));
        assert.equal(saved.accounts.at(-1).baseURL, expected);
    }
    for (const baseURL of ['https://user:pass@a.test', 'https://@a.test', 'https://a.test?', 'https://a.test#',
        'https://a.test?abc=1', 'https://a.test/#x', 'ftp://a.test', 'http://a.test', 'http://127.0.0.1.a.test',
        'https://a.test\\b', 'https://a.test/%GG', ' https://a.test', 'https:///a.test']) {
        await error(host.call('save', input({ baseURL })), 'bad-request');
    }
    assert.equal(host.credentials.writeCount, 6);
});

test('rejects invalid payloads and keys copied into public metadata without reflecting request data', async () => {
    const host = harness();
    await error(host.call('list', { unexpected: SECRET }), 'bad-request');
    for (const override of [
        { label: '' }, { label: `prefix ${SECRET}` }, { models: [SECRET] }, { models: [' with spaces '] }, { models: 'gpt-5' },
        { apiKey: '' }, { apiKey: undefined }, { apiKey: 'contains\nnewline' }, { apiKey: 'has whitespace' },
        { baseURL: `https://gateway.example/path/${SECRET}` }, { baseURL: `https://gateway.example/path/${SECRET.replace('s', '%73')}` },
        { apiKey: 'x', baseURL: 'https://gateway.example/path/x' }, { speedTiers: { fast: SECRET } },
        { speedTiers: { turbo: 'wrong' } }, { wire: SECRET }, { provider: '__proto__' }, { id: SECRET },
    ]) await error(host.call('save', input(override)), 'bad-request');
    assert.equal(host.credentials.writeCount, 0);
    const { accounts: [{ id }] } = await success(host.call('save', input()));
    await error(host.call('save', input({ id, apiKey: ROTATED, label: SECRET })), 'bad-request');
    await error(host.call('save', input({ apiKey: ROTATED, label: SECRET })), 'bad-request');
    assert.equal(host.credentials.writeCount, 1);
});

test('checks balance only on official DeepSeek origin and maps only documented fields', async () => {
    const requests = [];
    const host = harness({ fetchFn: async (url, options) => {
        requests.push({ url, options });
        return Response.json({ is_available: false, ignored: SECRET, balance_infos: [{
            currency: 'CNY', total_balance: '0.00', granted_balance: '1.25', topped_up_balance: '-1.25', extra: SECRET,
        }, { currency: 'USD', total_balance: '0.10' }] });
    } });
    const accounts = [];
    for (const overrides of [{}, { provider: 'claude' }, { provider: 'deepseek', baseURL: 'https://a.test' },
        { provider: 'deepseek', baseURL: 'https://api.deepseek.com/custom' }, { provider: 'deepseek', baseURL: 'https://api.deepseek.com:443/' }]) {
        accounts.push((await success(host.call('save', input(overrides)))).accounts.at(-1));
    }
    assert.equal(accounts[4].baseURL, 'https://api.deepseek.com/v1');
    for (const { id } of accounts.slice(0, 4)) {
        const result = await success(host.call('balance', { id }));
        assert.equal(result.status, 'unsupported');
        assert.match(result.url, /^https:\/\/platform\.(openai|claude|deepseek)\.com\//);
    }
    assert.deepEqual(requests, []);
    const start = Date.now();
    const value = await success(host.call('balance', { id: accounts[4].id }));
    const { checkedAt, ...balance } = value;
    assert.ok(checkedAt >= start && checkedAt <= Date.now());
    assert.deepEqual(balance, { status: 'available', available: false, balances: [
        { currency: 'CNY', total: '0.00', granted: '1.25', toppedUp: '-1.25' }, { currency: 'USD', total: '0.10' },
    ] });
    assert.ok(!JSON.stringify(value).includes(SECRET));
    assert.equal(requests.length, 1);
    const [{ url, options }] = requests;
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    assert.equal(options.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    assert.ok(options.signal instanceof AbortSignal);
});

test('sanitizes balance errors for upstream failures, redirects, unexpected amounts, and aborts', async () => {
    let fetchFn;
    let calls = 0;
    const host = harness({ fetchFn: (...args) => { calls++; return fetchFn(...args); } });
    const { accounts: [{ id }] } = await success(host.call('save', input({ provider: 'deepseek' })));
    for (const fake of [
        () => { throw new Error(SECRET); },
        () => new Response(SECRET, { status: 401 }),
        () => new Response(null, { status: 302, headers: { Location: `https://evil.test/${SECRET}` } }),
        () => ({ ok: true, redirected: true, json() { assert.fail('redirect body parsed'); } }),
        () => Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: SECRET }] }),
        () => Response.json({ is_available: SECRET, balance_infos: [] }),
    ]) {
        fetchFn = fake;
        await error(host.call('balance', { id }), 'balance-unavailable');
    }
    const controller = new AbortController();
    controller.abort(new Error(SECRET));
    await error(host.call('balance', { id }, controller.signal), 'balance-unavailable');
    assert.equal(calls, 6);
});

test('storage errors are generic and unknown record versions are not overwritten', async () => {
    const host = harness();
    host.credentials.record = { kind: 'grant', payload: { version: 999, apiKey: SECRET } };
    await error(host.call('list', {}), 'internal');
    await error(host.call('save', input()), 'internal');
    assert.equal(host.credentials.writeCount, 0);
    assert.equal(host.credentials.record.payload.version, 999);
    host.credentials.readRecord = async () => { throw new Error(`credentials I/O: ${SECRET}`); };
    host.credentials.modifyRecord = async () => { throw new Error(`credentials I/O: ${SECRET}`); };
    await error(host.call('list', {}), 'internal');
    await error(host.call('save', input()), 'internal');
});
