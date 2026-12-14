import { LlmAdapter, LlmError, attributionHeaders, CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE, isContextWindowExceededError, isQuotaExceededError } from '@deepseek-ai/dsh-llm';
import { idleWatchdog } from './providers/common.js';
import { streamAccountWithReplay } from './providers/replay.js';
import { resolveImages } from './translate/resolved.js';
import { assembleAnthropicMessages, requestBaseDigest, streamAnthropic, toAnthropicSystem, toAnthropicTools } from './translate/anthropic.js';
import { streamChatCompletions, toChatMessages, toChatTools } from './translate/chat-completions.js';
import { streamResponses, toResponsesInput, toResponsesTools } from './translate/responses.js';
import { API_ROUTES, accountCandidates, apiModelName, isOfficialApi, listApiModels, modelCapabilities, parseApiModelId, serviceTier } from './api-key-models.js';
import { API_KEY_CREDENTIAL_RECORD } from './api-key-store.js';

const PROVIDER_NAMES = { openai: 'OpenAI', claude: 'Claude', deepseek: 'DeepSeek' };
const FORMAT_SETTINGS = 'Edit this API key account in Settings → Subscriptions → Codex (ChatGPT).';
const FALLBACK_STATUSES = new Set([401, 402, 403, 429]);
const WIRE_PATHS = { responses: 'responses', messages: 'messages', 'chat-completions': 'chat/completions' };
const STREAM_ERROR_CODES = new Set(['EMPTY_RESPONSE', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'RATE_LIMIT', 'SERVER', 'AUTH', 'INVALID_REQUEST', CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE]);

function replayIdentity(account) {
    // Never derive persisted replay metadata from secret bytes.
    return JSON.stringify([account.id, account.replayId ?? account.id, account.baseURL, account.wire]);
}

function responseReplay(messages, provider, model) {
    const calls = new Map();
    for (const message of messages) {
        const source = message.source;
        if (message.role !== 'assistant' || source?.provider !== provider || source.model !== model) continue;
        const state = source.replayState?.response;
        if (state?.kind !== 'subscriptions-api-responses' || !Array.isArray(state.items)) continue;
        for (const block of message.content) if (block.type === 'tool-call') calls.set(String(block.id), state.items);
    }
    return id => calls.get(id);
}

/** Translate all three public protocols without any subscription/OAuth headers. */
export function makeApiKeyRequest(account, options, messages, speed) {
    const { provider, model, reasoningEffort, maxTokens, temperature, stop } = options;
    const tools = options.tools ?? [];
    const tier = serviceTier(account, model, speed);
    if (tier === null) throw new LlmError('The selected API Key does not offer this speed tier.', 'INVALID_REQUEST');
    const official = isOfficialApi(account);
    const headers = {
        ...attributionHeaders(),
        accept: 'text/event-stream', 'content-type': 'application/json',
        ...(account.wire === 'messages'
            ? { 'x-api-key': account.apiKey, 'anthropic-version': official ? '2026-10-21' : '2023-06-01' }
            : { authorization: `Bearer ${account.apiKey}` }),
    };
    const common = { model, stream: true };
    let body, binding, encrypted;
    if (account.wire === 'responses') {
        encrypted = official && /^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/.test(model);
        body = {
            ...common, ...toResponsesInput(messages, options.system, responseReplay(messages, provider, model)), store: false,
            ...(tools.length ? { tools: toResponsesTools(tools, { strict: false }) } : {}),
            ...(tier === undefined ? {} : { service_tier: tier }),
            ...(reasoningEffort ? { reasoning: { effort: reasoningEffort, summary: 'auto' } } : {}),
            ...(encrypted ? { include: ['reasoning.encrypted_content'] } : {}),
            ...(temperature !== undefined && !encrypted ? { temperature } : {}),
            ...(maxTokens !== undefined ? { max_output_tokens: maxTokens } : {}),
        };
    } else if (account.wire === 'messages') {
        // Reuse the translator's system/history split, but never claim Claude Code identity.
        const system = toAnthropicSystem(options.system, messages).slice(1);
        const wireTools = toAnthropicTools(tools);
        const history = assembleAnthropicMessages(messages, { provider, model, base: requestBaseDigest(system, wireTools) });
        binding = history.binding;
        body = {
            ...common, messages: history.messages,
            ...(system.length ? { system } : {}),
            ...(wireTools.length ? { tools: wireTools } : {}),
            max_tokens: maxTokens ?? (official && /^claude-.*-5(?:-|$)/.test(model) ? 32000 : 8192),
            ...(reasoningEffort ? { output_config: { effort: reasoningEffort } } : {}),
            ...(stop?.length ? { stop_sequences: stop } : {}),
            ...(temperature !== undefined && !reasoningEffort && !/^claude-.*-5(?:-|$)/.test(model) ? { temperature } : {}),
        };
    } else {
        if (account.provider === 'openai' && official && tools.length && /^gpt-6(?:-astra|\.1-sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
            throw new LlmError(`This OpenAI model requires the Responses API for tool calls. ${FORMAT_SETTINGS}`, 'INVALID_REQUEST');
        }
        const deepseek = account.provider === 'deepseek' && official;
        const deepseekV4 = deepseek && /^(?:deepseek-flash|deepseek-v4-(?:flash(?:-vision-exp)?|pro))$/.test(model);
        const thinking = deepseekV4 ? reasoningEffort !== 'none' : deepseek && model === 'deepseek-reasoner';
        const replay = thinking && tools.length ? message => message.source?.kind === 'model' && message.source.provider === provider
            ? message.content.filter(block => block.type === 'reasoning').map(block => block.text).join('') : '' : undefined;
        const wireMessages = toChatMessages(messages, options.system, replay);
        if (deepseek) for (const message of wireMessages) if (message.role === 'developer') message.role = 'system';
        body = {
            ...common, messages: wireMessages, stream_options: { include_usage: true },
            ...(tools.length ? { tools: toChatTools(tools) } : {}),
            ...(tier === undefined ? {} : { service_tier: tier }),
            ...(deepseekV4 ? { thinking: { type: thinking ? 'enabled' : 'disabled' } } : {}),
            ...(reasoningEffort && reasoningEffort !== 'none' ? { reasoning_effort: reasoningEffort } : {}),
            ...(temperature !== undefined && !thinking && !(official && /^gpt-[56]/.test(model)) ? { temperature } : {}),
            ...(maxTokens !== undefined ? { [account.provider === 'openai' && official ? 'max_completion_tokens' : 'max_tokens']: maxTokens } : {}),
            ...(stop?.length ? { stop } : {}),
        };
    }
    return { url: `${account.baseURL}/${WIRE_PATHS[account.wire]}`, headers, body, binding, encrypted };
}

/** The source response is never included in a visible error (it can echo the key). */
async function apiHttpError(response, account) {
    const { provider, wire } = account;
    const { status } = response;
    const reader = response.body?.getReader();
    let snippet = '';
    if (reader) {
        try {
            const decoder = new TextDecoder();
            for (let i = 0; i < 6 && snippet.length < 4096; i++) {
                const { value, done } = await reader.read();
                if (done) break;
                snippet += decoder.decode(value.subarray(0, 4096), { stream: true });
            }
        } catch { /* status already known */ }
        finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    const code = status === 401 || status === 403 ? 'AUTH'
        : status === 402 || status === 429 && isQuotaExceededError(snippet) ? QUOTA_EXCEEDED_CODE
        : status === 429 ? 'RATE_LIMIT'
        : status === 400 && isContextWindowExceededError(snippet) ? CONTEXT_WINDOW_EXCEEDED_CODE
        : status === 408 || status === 504 ? 'TIMEOUT'
        : status >= 500 ? 'SERVER' : 'INVALID_REQUEST';
    const retry = response.headers.get('retry-after');
    const delay = retry !== null && /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000
        : retry !== null ? Date.parse(retry) - Date.now() : 0;
    const unsupportedTools = status === 400 && provider === 'openai' && wire === 'chat-completions'
        && /["'](?:tools|tool_choice)["']|function\s+call/i.test(snippet) && /(?:unsupported|not supported|Responses)/i.test(snippet);
    const hint = unsupportedTools ? ` This model may require the Responses API for tool calls. ${FORMAT_SETTINGS}` : '';
    return new LlmError(`${PROVIDER_NAMES[provider]} API request failed (HTTP ${status}).${hint}`, code, {
        status, ...(Number.isSafeInteger(delay) && delay > 0 && delay <= 2_147_483_647 ? { providerRetryAfterMs: delay } : {}),
    });
}

function encryptedItem(item) {
    if (item?.type !== 'reasoning' || typeof item.id !== 'string' || !item.id
        || typeof item.encrypted_content !== 'string' || !item.encrypted_content) return;
    return {
        id: item.id, summary: Array.isArray(item.summary) ? item.summary : [], encrypted_content: item.encrypted_content,
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
    };
}

export class ApiKeyAdapter extends LlmAdapter {
    constructor(provider, store, { fetchFn = fetch, attachments = () => undefined, idleMs = 300000 } = {}) {
        super();
        Object.assign(this, { provider, store, fetchFn, attachments, idleMs });
    }
    providerInfo(id) { return { id, name: PROVIDER_NAMES[this.provider] }; }
    async listModels() { return listApiModels(await this.store.read(), this.provider); }
    async prepareCall(provider, id, signal) {
        signal?.throwIfAborted();
        const route = parseApiModelId(id);
        const state = await this.store.read();
        signal?.throwIfAborted();
        const accounts = accountCandidates(state, this.provider, route);
        if (!accounts.length) throw new LlmError('No configured API Key offers the selected model and speed.', 'INVALID_REQUEST');
        const account = accounts[0];
        const info = { provider, id, name: apiModelName(state, this.provider, route, account), ...modelCapabilities(account, route.model) };
        return { model: info, stream: options => this.dispatch(options, route, accounts) };
    }
    async resolveModel(provider, model) { return (await this.prepareCall(provider, model)).model; }
    async *stream(options) {
        yield* (await this.prepareCall(options.provider, options.model, options.signal)).stream(options);
    }
    async *dispatch(options, route, accounts) {
        const messages = await resolveImages(options.messages, this.attachments(), options.signal);
        for (const [index, account] of accounts.entries()) {
            options.signal?.throwIfAborted();
            let emitted = false;
            try {
                const adapter = { streamAccount: request => this.request(account, request, route.speed) };
                for await (const chunk of streamAccountWithReplay(adapter, { ...options, messages }, replayIdentity(account), route.model)) {
                    emitted = true;
                    yield chunk;
                }
                return;
            } catch (error) {
                if (emitted || options.signal?.aborted || index === accounts.length - 1 || !FALLBACK_STATUSES.has(error?.failure?.status)) throw error;
            }
        }
    }
    async *request(account, options, speed) {
        const request = makeApiKeyRequest(account, options, options.messages, speed);
        const watchdog = idleWatchdog(options.signal, this.idleMs);
        try {
            let response;
            try {
                response = await this.fetchFn(request.url, {
                    method: 'POST', headers: request.headers, body: JSON.stringify(request.body),
                    redirect: 'error', signal: watchdog.signal,
                });
            } catch {
                if (options.signal?.aborted) throw new LlmError('API request cancelled.', 'ABORTED');
                if (watchdog.timedOut()) throw new LlmError('Provider API request timed out.', 'TIMEOUT');
                throw new LlmError('Could not reach the provider API. Check the address and network.', 'TRANSPORT');
            }
            watchdog.pulse();
            if (!response.ok) throw await apiHttpError(response, account);
            if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
                await response.body?.cancel().catch(() => {});
                throw new LlmError('Provider did not return an event stream. Check the API protocol and address.', 'MALFORMED_RESPONSE');
            }
            const items = new Map();
            const transform = event => {
                const candidates = event.type === 'response.output_item.done' ? [event.item]
                    : event.type === 'response.completed' ? (event.response?.output ?? []) : [];
                if (request.encrypted) for (const candidate of candidates) {
                    const item = encryptedItem(candidate);
                    if (item && typeof item.id === 'string') items.set(item.id, item);
                }
                return event;
            };
            const source = account.wire === 'messages' ? streamAnthropic(response.body, watchdog.pulse, request.binding)
                : account.wire === 'responses' ? streamResponses(response.body, watchdog.pulse, transform)
                : streamChatCompletions(response.body, watchdog.pulse);
            try {
                for await (const chunk of source) {
                    if (chunk.type === 'finish' && items.size && chunk.reason.kind === 'tool-calls') {
                        yield { ...chunk, replayState: { response: { kind: 'subscriptions-api-responses', items: [...items.values()] } } };
                    } else yield chunk;
                }
            } catch (error) {
                const original = error?.failure?.code;
                const code = options.signal?.aborted ? 'ABORTED' : watchdog.timedOut() ? 'TIMEOUT'
                    : STREAM_ERROR_CODES.has(original) ? original : 'STREAM_CLOSED';
                throw new LlmError(`${PROVIDER_NAMES[this.provider]} stream failed (${code}).`, code);
            }
        } finally { watchdog.stop(); }
    }
}

export function installApiKeyAdapters(ctx, store, options) {
    for (const [provider, route] of Object.entries(API_ROUTES)) {
        ctx.llm.registerAdapter([route], new ApiKeyAdapter(provider, store, options));
    }
    ctx.on('credentials/record-updated', key => {
        if (key !== API_KEY_CREDENTIAL_RECORD) return;
        // Keep route identity and registry order; notify only that the model directory changed.
        for (const route of Object.values(API_ROUTES)) ctx.emit('llm/models-updated', route);
    });
}
