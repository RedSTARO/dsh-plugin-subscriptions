import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import { ApiKeyAdapter, installApiKeyAdapters } from '../lib/api-key-adapter.js';
import { API_ROUTES, apiModelId } from '../lib/api-key-models.js';
import { API_KEY_CREDENTIAL_RECORD, OFFICIAL_API_URLS } from '../lib/api-key-store.js';

const KEY = 'sk-synthetic-primary-123';
const ALT_KEY = 'sk-synthetic-secondary-456';
const MODEL = 'gpt-6.2-sol';
const MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'synthetic input' }] }];
const TOOLS = [{ name: 'lookup', description: 'Synthetic tool', parameters: { type: 'object', properties: {} } }];
const UPSTREAM_DETAIL = `Untrusted gateway echoed ${KEY} to https://synthetic-gateway.example/secret-path`;
const WIRE = { openai: 'responses', claude: 'messages', deepseek: 'chat-completions' };

function account(provider, model, overrides = {}) {
    return { id: 'primary', label: 'Primary', provider, apiKey: KEY, baseURL: OFFICIAL_API_URLS[provider],
        wire: WIRE[provider], models: [model], speedTiers: { fast: 'fast', ultrafast: 'ultrafast' }, ...overrides };
}

function streamOptions(provider, model, extra = {}) {
    return { provider: API_ROUTES[provider], model, messages: MESSAGES, signal: new AbortController().signal,
        maxTokens: 512, ...extra };
}

function sse(...events) {
    const body = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function completion(wire) {
    switch (wire) {
        case 'responses': return sse(
            { type: 'response.output_text.delta', item_id: 'msg-1', content_index: 0, delta: 'synthetic output' },
            { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4 } } },
        );
        case 'messages': return sse(
            { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'synthetic output' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
            { type: 'message_stop' },
        );
        case 'chat-completions': return sse(
            { choices: [{ delta: { content: 'synthetic output' }, finish_reason: null }] },
            { choices: [{ delta: {}, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } },
            '[DONE]',
        );
        default: throw new Error('Unrecognized fixture wire');
    }
}

function adapter(provider, accounts, reply) {
    const requests = [];
    const store = { read: async () => ({ accounts: structuredClone(accounts), defaults: { [provider]: accounts[0].id } }) };
    return {
        requests,
        value: new ApiKeyAdapter(provider, store, { fetchFn: async (url, options) => {
            const request = { ...options, url, headers: new Headers(options.headers), body: JSON.parse(options.body) };
            requests.push(request);
            return reply(request, requests.length);
        } }),
    };
}

async function collect(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
}

async function expectSafeError(operation, codes) {
    await assert.rejects(operation, error => {
        assert.ok(codes.includes(error.failure?.code), `unexpected code ${error.failure?.code}`);
        const encoded = JSON.stringify({ stack: error.stack, message: error.message, failure: error.failure, cause: error.cause });
        for (const hidden of [KEY, ALT_KEY, 'synthetic-gateway.example/secret-path', 'Untrusted gateway echoed']) {
            assert.ok(!encoded.includes(hidden), 'visible error included upstream detail');
        }
        return true;
    });
}

const PROTOCOLS = [
    { provider: 'openai', model: MODEL, path: 'responses', payload: 'input', maxTokens: 'max_output_tokens' },
    { provider: 'claude', model: 'claude-sonnet-5-5', path: 'messages', payload: 'messages', maxTokens: 'max_tokens' },
    { provider: 'deepseek', model: 'deepseek-v4-pro', path: 'chat/completions', payload: 'messages', maxTokens: 'max_tokens' },
];

for (const { provider, model, path, payload, maxTokens } of PROTOCOLS) {
    test(`${provider} translates its request and streams text, usage, and finish`, async () => {
        const fixture = account(provider, model);
        const { value, requests } = adapter(provider, [fixture], () => completion(fixture.wire));
        const chunks = await collect(value.stream(streamOptions(provider, model, { tools: TOOLS })));
        assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['synthetic output']);
        assert.equal(chunks.at(-2).type, 'usage');
        assert.equal(chunks.at(-2).usage.inputTokens, 3);
        assert.equal(chunks.at(-2).usage.outputTokens, 4);
        assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' });
        assert.equal(requests.length, 1);
        const [request] = requests;
        assert.equal(request.url, `${OFFICIAL_API_URLS[provider]}/${path}`);
        assert.equal(request.method, 'POST');
        assert.equal(request.redirect, 'error');
        assert.equal(request.headers.get('accept'), 'text/event-stream');
        if (provider === 'claude') {
            assert.equal(request.headers.get('x-api-key'), KEY);
            assert.equal(request.headers.get('authorization'), null);
            assert.ok(request.headers.get('anthropic-version'));
        } else {
            assert.equal(request.headers.get('authorization'), `Bearer ${KEY}`);
            assert.equal(request.headers.get('x-api-key'), null);
        }
        assert.equal(request.body.model, model);
        assert.equal(request.body.stream, true);
        assert.equal(request.body[maxTokens], 512);
        assert.match(JSON.stringify(request.body[payload]), /synthetic input/);
        const [tool] = request.body.tools;
        assert.equal((tool.function ?? tool).name, 'lookup');
        assert.equal(JSON.stringify(request.body).includes(KEY), false);
        if (provider === 'openai') {
            assert.equal(request.body.store, false);
            assert.equal(request.body.service_tier, 'default');
        } else assert.equal(Object.hasOwn(request.body, 'service_tier'), false);
    });
}

test('OpenAI lists only account-bound speed variants and keeps unpinned selections callable', async () => {
    const fixture = account('openai', MODEL, { models: [MODEL, 'gpt-4o'] });
    const { value, requests } = adapter('openai', [fixture], () => completion('responses'));
    const listed = await value.listModels();
    const ids = new Set(listed.map(model => model.id));
    assert.equal(ids.size, 5);
    assert.ok(listed.every(model => model.badge?.text.en === 'API key'));
    for (const speed of ['standard', 'fast', 'ultrafast']) {
        const oldId = apiModelId(MODEL, speed);
        const pinned = apiModelId(MODEL, speed, fixture.id);
        assert.ok(!ids.has(oldId));
        assert.ok(ids.has(pinned));
        for (const id of [oldId, pinned]) await collect(value.stream(streamOptions('openai', id)));
    }
    assert.ok(ids.has(apiModelId('gpt-4o', 'fast', fixture.id)));
    assert.ok(!ids.has(apiModelId('gpt-4o', 'ultrafast', fixture.id)));
    assert.deepEqual(requests.map(({ body }) => [body.model, body.service_tier]),
        ['default', 'default', 'fast', 'fast', 'ultrafast', 'ultrafast'].map(tier => [MODEL, tier]));
});

test('custom gateway preserves exact fast tier values and omits an unconfigured standard or disabled tier', async () => {
    const model = 'custom/reasoner';
    const fixture = account('openai', model, { baseURL: 'https://gateway.example/api/v9', wire: 'chat-completions',
        speedTiers: { fast: 'gateway-priority', ultrafast: 'gateway_ultra' } });
    const { value, requests } = adapter('openai', [fixture], () => completion(fixture.wire));
    for (const speed of ['standard', 'fast', 'ultrafast']) await collect(value.stream(streamOptions('openai', apiModelId(model, speed))));
    assert.deepEqual(requests.map(({ body }) => body.service_tier), [undefined, 'gateway-priority', 'gateway_ultra']);
    assert.ok(requests.every(({ url, body }) => url === 'https://gateway.example/api/v9/chat/completions' && body.model === model));
    const disabled = adapter('openai', [{ ...fixture, speedTiers: { fast: '', ultrafast: '' } }], () => assert.fail('disabled tier caused a fetch'));
    await expectSafeError(collect(disabled.value.stream(streamOptions('openai', apiModelId(model, 'fast')))), ['INVALID_REQUEST']);
    assert.equal(disabled.requests.length, 0);
});

test('fallback is same endpoint and protocol only on eligible failures; pinned choices never fall back', async () => {
    const primary = account('openai', MODEL);
    const otherOrigin = account('openai', MODEL, { id: 'other-origin', baseURL: 'https://other.example/v1', apiKey: 'unused-origin' });
    const otherPath = account('openai', MODEL, { id: 'other-path', baseURL: 'https://api.openai.com/different/v1', apiKey: 'unused-path' });
    const otherWire = account('openai', MODEL, { id: 'other-wire', wire: 'chat-completions', apiKey: 'unused-wire' });
    const fallback = account('openai', MODEL, { id: 'fallback', apiKey: ALT_KEY });
    const all = [primary, otherOrigin, otherPath, otherWire, fallback];
    const { value, requests } = adapter('openai', all, (_request, index) => index === 1
        ? new Response(UPSTREAM_DETAIL, { status: 401 }) : completion('responses'));
    await collect(value.stream(streamOptions('openai', MODEL)));
    assert.deepEqual(requests.map(request => [request.url, request.headers.get('authorization')]), [
        [`${primary.baseURL}/responses`, `Bearer ${KEY}`], [`${primary.baseURL}/responses`, `Bearer ${ALT_KEY}`],
    ]);
    const pinned = adapter('openai', all, () => new Response(UPSTREAM_DETAIL, { status: 401 }));
    await expectSafeError(collect(pinned.value.stream(streamOptions('openai', apiModelId(MODEL, 'standard', primary.id)))), ['AUTH']);
    assert.equal(pinned.requests.length, 1);
    assert.equal(pinned.requests[0].headers.get('authorization'), `Bearer ${KEY}`);
    const pinnedElsewhere = adapter('openai', all, () => completion('responses'));
    await collect(pinnedElsewhere.value.stream(streamOptions('openai', apiModelId(MODEL, 'standard', otherOrigin.id))));
    assert.equal(pinnedElsewhere.requests[0].url, `${otherOrigin.baseURL}/responses`);
    assert.equal(pinnedElsewhere.requests[0].headers.get('authorization'), `Bearer ${otherOrigin.apiKey}`);
});

test('fallback never substitutes a different gateway tier on the same endpoint', async () => {
    const primary = account('openai', 'custom-model', { baseURL: 'https://gateway.example/v1',
        speedTiers: { fast: 'gateway-priority', ultrafast: '' } });
    const alternate = account('openai', 'custom-model', { ...primary, id: 'alternate', apiKey: ALT_KEY,
        speedTiers: { fast: 'gateway-express', ultrafast: '' } });
    const { value, requests } = adapter('openai', [primary, alternate], () => new Response(UPSTREAM_DETAIL, { status: 429 }));
    await expectSafeError(collect(value.stream(streamOptions('openai', apiModelId('custom-model', 'fast')))), ['RATE_LIMIT']);
    assert.deepEqual(requests.map(({ body }) => body.service_tier), ['gateway-priority']);
});

test('upstream HTTP, stream, malformed payload and transport errors do not expose credentials or raw diagnostics', async () => {
    const fixture = account('openai', MODEL);
    const fallback = account('openai', MODEL, { id: 'fallback', apiKey: ALT_KEY });
    const cases = [
        { reply: () => new Response(UPSTREAM_DETAIL, { status: 500 }), codes: ['SERVER'] },
        { reply: () => sse({ type: 'error', error: { code: 'server_error', message: UPSTREAM_DETAIL } }), codes: ['SERVER'] },
        { reply: () => sse(UPSTREAM_DETAIL), codes: ['MALFORMED_RESPONSE'] },
        { reply: () => { throw new Error(UPSTREAM_DETAIL); }, codes: ['TRANSPORT'] },
    ];
    for (const { reply, codes } of cases) {
        const { value, requests } = adapter('openai', [fixture, fallback], reply);
        await expectSafeError(collect(value.stream(streamOptions('openai', MODEL))), codes);
        assert.equal(requests.length, 1);
    }
});

function assistantFrom(provider, model, chunks) {
    const assembler = new BlockAssembler();
    for (const chunk of chunks) assembler.push(chunk);
    assert.equal(assembler.finish.kind, 'tool-calls');
    return assembler.message({ provider: API_ROUTES[provider], model, replayState: assembler.replayState });
}

const toolResult = { role: 'tool', toolCallId: 'call_test', content: [{ type: 'text', text: 'synthetic result' }] };
const reasoningItem = { id: 'rs_test', type: 'reasoning', summary: [], encrypted_content: 'synthetic-ciphertext' };
const callItem = { id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'lookup', arguments: '{}' };

const TOOL_TURNS = [
    {
        provider: 'openai', model: MODEL, wire: 'responses',
        first: () => sse(
            { type: 'response.output_item.done', item: reasoningItem },
            { type: 'response.output_item.added', item: callItem },
            { type: 'response.output_item.done', item: callItem },
            { type: 'response.completed', response: { output: [reasoningItem, callItem] } },
        ),
        assertRequest(body) {
            assert.deepEqual(body.input.slice(-3).map(item => item.type), ['reasoning', 'function_call', 'function_call_output']);
            assert.equal(body.input.at(-3).encrypted_content, 'synthetic-ciphertext');
            assert.equal(body.input.at(-2).call_id, 'call_test');
            assert.equal(body.input.at(-1).call_id, 'call_test');
        },
    },
    {
        provider: 'claude', model: 'claude-opus-5-5', wire: 'messages',
        first: () => sse(
            { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'synthetic-signature' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_test', name: 'lookup', input: {} } },
            { type: 'content_block_stop', index: 1 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
            { type: 'message_stop' },
        ),
        assertRequest(body) {
            assert.deepEqual(body.messages.at(-2).content.map(block => block.type), ['thinking', 'tool_use']);
            assert.deepEqual(body.messages.at(-2).content[0], { type: 'thinking', thinking: '', signature: 'synthetic-signature' });
            assert.equal(body.messages.at(-1).content[0].tool_use_id, 'call_test');
        },
    },
    {
        provider: 'deepseek', model: 'deepseek-flash', wire: 'chat-completions',
        first: () => sse(
            { choices: [{ delta: { reasoning_content: 'synthetic reasoning' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_test', function: { name: 'lookup', arguments: '{}' } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            '[DONE]',
        ),
        assertRequest(body) {
            assert.equal(body.messages.at(-2).reasoning_content, 'synthetic reasoning');
            assert.equal(body.messages.at(-2).tool_calls[0].id, 'call_test');
            assert.equal(body.messages.at(-1).tool_call_id, 'call_test');
        },
    },
];

for (const { provider, model, wire, first, assertRequest } of TOOL_TURNS) {
    test(`${provider} preserves same-account history through a tool result`, async () => {
        const { value, requests } = adapter(provider, [account(provider, model)], (_request, index) => index === 1 ? first() : completion(wire));
        const options = streamOptions(provider, model, { tools: TOOLS });
        const assistant = assistantFrom(provider, model, await collect(value.stream(options)));
        await collect(value.stream({ ...options, messages: [...MESSAGES, assistant, toolResult] }));
        assertRequest(requests[1].body);
    });
}

test('OpenAI replay stays on the originating key; pinned names match the subscription model picker', async () => {
    const primary = account('openai', MODEL);
    const other = account('openai', MODEL, { id: 'other', label: 'My backup', apiKey: ALT_KEY });
    const { value, requests } = adapter('openai', [primary, other], (_request, index) => index === 1 ? TOOL_TURNS[0].first() : completion('responses'));
    const primaryModel = apiModelId(MODEL, 'fast', primary.id);
    const otherModel = apiModelId(MODEL, 'fast', other.id);
    assert.equal((await value.resolveModel(API_ROUTES.openai, otherModel)).name, `My backup · ${MODEL} (Fast)`);
    const options = streamOptions('openai', primaryModel, { tools: TOOLS });
    const assistant = assistantFrom('openai', primaryModel, await collect(value.stream(options)));
    await collect(value.stream({ ...options, model: otherModel, messages: [...MESSAGES, assistant, toolResult] }));
    assert.ok(!requests[1].body.input.some(item => item.type === 'reasoning'));
});

test('credential saves publish catalog changes without replacing any registered routes', () => {
    const routes = [];
    const events = [];
    let onRecord;
    installApiKeyAdapters({
        llm: { registerAdapter: ([id], value) => {
            routes.push(value.providerInfo(id));
            return { replace: () => assert.fail('catalog changes must not re-register routes') };
        } },
        on: (name, on) => { assert.equal(name, 'credentials/record-updated'); onRecord = on; },
        emit: (...args) => events.push(args),
    }, {}, { fetchFn: () => assert.fail('registering must not fetch') });
    assert.deepEqual(routes.map(({ id }) => id), Object.values(API_ROUTES));
    onRecord('another-plugin/keys');
    assert.deepEqual(events, []);
    onRecord(API_KEY_CREDENTIAL_RECORD);
    assert.deepEqual(events, Object.values(API_ROUTES).map(route => ['llm/models-updated', route]));
});

test('official OpenAI Chat Completions directs incompatible tool callers to Responses', async () => {
    const fixture = account('openai', MODEL, { wire: 'chat-completions' });
    const { value } = adapter('openai', [fixture], () => Response.json({
        error: {
            code: 'unsupported_parameter', param: 'tools', type: 'invalid_request_error',
            message: `Unsupported parameter: 'tools' is not supported with this model on Chat Completions. ${UPSTREAM_DETAIL}`,
        },
    }, { status: 400 }));
    await assert.rejects(collect(value.stream(streamOptions('openai', MODEL, { tools: TOOLS }))), error => {
        assert.equal(error.failure?.code, 'INVALID_REQUEST');
        assert.match(error.message, /Responses/i);
        assert.equal(error.message.includes(KEY), false);
        return true;
    });
});
