import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchApiKeyCatalog, MAX_API_CATALOG_MODELS } from '../lib/api-key-catalog.js';

const SECRET = 'sk-unit-catalog-secret';
const PREVIOUS = 'sk-unit-previous-secret';
const account = (provider, baseURL) => ({ provider, baseURL, apiKey: SECRET });

for (const provider of ['openai', 'deepseek']) {
    test(`${provider} discovery uses only the configured models endpoint, preserves order and strips unsafe fields`, async () => {
        const connection = account(provider, 'https://compatible.example/proxy/v1');
        const calls = [];
        const result = await fetchApiKeyCatalog(connection, { redactKeys: [PREVIOUS], fetchFn: async (url, init) => {
            calls.push({ url, init });
            return Response.json({ next: 'https://ignored.example', data: [
                { id: 'alpha', name: ' Alpha ', fake: { apiKey: SECRET } },
                { id: 'alpha', display_name: 'Duplicate' }, { id: 'deprecated', lifecycle: 'deprecated' },
                { id: 'bad id' }, { id: '~speed:fast:demo' }, { id: SECRET }, { id: encodeURIComponent(`key=${PREVIOUS}`) },
                { id: 'bad-name', name: `echoed ${SECRET}` }, { id: 'bidi', name: 'A\u202EB' }, { id: 'control', name: 'A\u0009B' },
                { id: 'large', display_name: 'X'.repeat(201) }, { id: 'retired', lifecycle: 'retired' },
                { id: 'https://never.example/secret' }, { id: 'url-name', name: 'From https://never.example' },
                { id: encodeURIComponent('http://never.example/model') },
                { id: 'provider/path:test', display_name: 'Provider Test', max_tokens: 7000 },
            ] });
        } });
        assert.deepEqual(result, { models: [
            { id: 'alpha', name: 'Alpha' }, { id: 'deprecated' }, { id: 'bad-name' }, { id: 'bidi' }, { id: 'control' },
            { id: 'large' }, { id: 'url-name' }, { id: 'provider/path:test', name: 'Provider Test' },
        ], truncated: false });
        assert.equal(calls.length, 1);
        const request = calls[0];
        assert.equal(request.url, `${connection.baseURL}/models`);
        assert.equal(request.init.method, 'GET');
        assert.equal(request.init.redirect, 'error');
        assert.equal(request.init.headers.authorization, `Bearer ${SECRET}`);
        assert.ok(request.init.signal instanceof AbortSignal);
    });
}

test('Claude discovery uses the API key and version and pages using a bounded same-endpoint cursor', async () => {
    const connection = account('claude', 'https://api.anthropic.com/v1');
    const requests = [];
    const result = await fetchApiKeyCatalog(connection, { fetchFn: async (url, init) => {
        requests.push(url);
        assert.equal(init.headers['x-api-key'], SECRET);
        assert.equal(init.headers['anthropic-version'], '2026-10-21');
        assert.equal(init.headers.authorization, undefined);
        assert.equal(init.redirect, 'error');
        return new URL(url).searchParams.has('after_id')
            ? Response.json({ data: [{ id: 'claude-other' }], has_more: false })
            : Response.json({ data: [{ id: 'claude-primary', display_name: 'Claude Primary' }], has_more: true, last_id: 'claude-primary:alt' });
    } });
    assert.deepEqual(requests, [`${connection.baseURL}/models`, `${connection.baseURL}/models?after_id=claude-primary%3Aalt`]);
    assert.deepEqual(result, { models: [{ id: 'claude-primary', name: 'Claude Primary' }, { id: 'claude-other' }], truncated: false });
});

test('Claude pagination does not follow a repeating cursor or send an echoed key as a cursor', async () => {
    for (const last_id of ['fixed', SECRET]) {
        let count = 0;
        const result = await fetchApiKeyCatalog(account('claude', 'https://claude.example/v1'), { fetchFn: async (_url, init) => {
            count++;
            assert.equal(init.headers['anthropic-version'], '2023-06-01');
            return Response.json({ data: [{ id: 'visible' }], has_more: true, last_id });
        } });
        assert.equal(count, last_id === SECRET ? 1 : 2);
        assert.deepEqual(result, { models: [{ id: 'visible' }], truncated: true });
    }
});

test('returns a truncated indicator when more than the bounded discovery count is available', async () => {
    for (const count of [MAX_API_CATALOG_MODELS, MAX_API_CATALOG_MODELS + 1]) {
        const result = await fetchApiKeyCatalog(account('openai', 'https://api.openai.com/v1'), { fetchFn: async () => Response.json({
            data: Array.from({ length: count }, (_, index) => ({ id: `model-${index}` })),
        }) });
        assert.equal(result.models.length, MAX_API_CATALOG_MODELS);
        assert.equal(result.truncated, count > MAX_API_CATALOG_MODELS);
    }
});

test('stops at the raw-row bound even if most returned rows are invalid', async () => {
    const { models, truncated } = await fetchApiKeyCatalog(account('openai', 'https://api.openai.com/v1'), {
        fetchFn: async () => Response.json({ data: [{ id: 'first' }, ...Array(5000).fill(null), { id: 'last' }] }),
    });
    assert.deepEqual(models, [{ id: 'first' }]);
    assert.equal(truncated, true);
});

test('request cancellation settles a stalled upstream body or fetch even if it ignores AbortSignal', async () => {
    for (const stall of ['fetch', 'body']) {
        const controller = new AbortController();
        let reached;
        const pending = new Promise(resolve => { reached = resolve; });
        let upstreamSignal;
        const discovery = fetchApiKeyCatalog(account('openai', 'https://api.openai.com/v1'), {
            signal: controller.signal,
            fetchFn: async (_url, init) => {
                upstreamSignal = init.signal;
                if (stall === 'fetch') { reached(); return new Promise(() => {}); }
                return new Response(new ReadableStream({ pull() { reached(); return new Promise(() => {}); } }));
            },
        });
        await pending;
        controller.abort(new Error(SECRET));
        await assert.rejects(discovery, error => error.code === 'catalog-unavailable' && !String(error).includes(SECRET));
        assert.ok(upstreamSignal.aborted);
    }
});

test('catalog failures have safe fixed codes and no upstream response, key, or cause', async () => {
    const connection = account('openai', 'https://api.openai.com/v1');
    for (const { response, code = 'catalog-unavailable' } of [
        { response: () => new Response(SECRET, { status: 401 }), code: 'catalog-auth' },
        { response: () => new Response(SECRET, { status: 403 }), code: 'catalog-auth' },
        { response: () => new Response(SECRET, { status: 500 }) },
        { response: () => new Response(SECRET, { status: 302, headers: { location: 'https://never.example' } }) },
        { response: () => new Response(SECRET) },
        { response: () => new Response('', { headers: { 'content-length': '5000000' } }) },
        { response: () => Response.json({ data: [{ id: 'wont-parse', filler: 'a'.repeat(2 * 1024 * 1024) }] }) },
        { response: () => { throw new Error(`Reflected ${SECRET}`); } },
    ]) await assert.rejects(fetchApiKeyCatalog(connection, { fetchFn: async () => response() }), error =>
        error.code === code && !String(error).includes(SECRET) && !error.cause);
    await assert.rejects(fetchApiKeyCatalog(connection, { signal: AbortSignal.abort(), fetchFn: () => assert.fail('cancelled request sent') }),
        { code: 'catalog-unavailable' });
});
