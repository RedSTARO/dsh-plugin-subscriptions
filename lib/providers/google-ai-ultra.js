import { setTimeout as sleep } from 'node:timers/promises';
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { proxiedFetch } from '../http.js';
import { GoogleInteractionsStream, googleInteractionsRequest } from '../translate/google-ai-ultra.js';
import { resolveImages } from '../translate/resolved.js';
import { parseSse } from '../translate/sse.js';
import { effortDisplayName, idleWatchdog, mapFetchFailure, mergeReasoning, withAbortSignal } from './common.js';
import { classifyGoogleAiUltraError, GoogleAllowanceCooldowns, googleAiUltraLlmError } from './google-ai-ultra-errors.js';
import { GOOGLE_AI_ULTRA_CONTEXT_WINDOW, SINGLE_REQUEST_OUTPUT_CAP, googleThinkingProfile } from './google-ai-ultra-models.js';
export function googleInteractionsUrl(baseURL = 'https://generativelanguage.googleapis.com/v1beta') {
    const url = new URL(baseURL.trim());
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password) {
        throw new Error('Invalid Google AI Ultra base URL');
    }
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v\d+(?:(?:alpha|beta)\d*)?$/i, '')
        + '/v1beta/interactions:createPerUserQuota';
    url.search = '';
    url.hash = '';
    return url.href;
}
class GoogleRequestError extends Error {
    decision;
    constructor(decision) {
        super(decision.message);
        this.decision = decision;
    }
}
export class GoogleAiUltraAdapter extends LlmAdapter {
    options;
    url;
    cooldowns;
    constructor(options) {
        super();
        this.options = options;
        this.url = googleInteractionsUrl(options.baseURL);
        this.cooldowns = options.cooldowns ?? new GoogleAllowanceCooldowns();
    }
    providerInfo(provider) { return { id: provider, name: 'Google AI Ultra' }; }
    providerRetryPolicy() {
        // All request retries are accounted for here, including the one-time 401 refresh.
        return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0 };
    }
    listModels(provider) { return this.listOwnModels(provider); }
    async listOwnModels(provider) {
        return this.options.models.map(({ id, name }) => ({ provider, id, name: name ?? id }));
    }
    clearAccountCatalog() {
        // The catalog is fixed. Sign-in transitions clear quota cooldowns independently.
    }
    resolveModel(provider, model) {
        return this.resolveOwnModel(provider, model);
    }
    async resolveOwnModel(provider, model) {
        const entry = this.options.models.find(item => item.id === model);
        if (!entry)
            throw new LlmError('Unknown Google AI Ultra model: ' + model, 'NO_ADAPTER');
        const profile = googleThinkingProfile(model);
        const reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), profile && {
            efforts: profile.levels.map(level => ({ id: ReasoningEffortId(level), name: effortDisplayName(level) })),
            defaultEffort: ReasoningEffortId(profile.defaultLevel),
        });
        return {
            provider, id: model, name: entry.name ?? model,
            inputModalities: entry.inputModalities ?? ['text', 'image'],
            context: { contextWindow: entry.contextWindow ?? GOOGLE_AI_ULTRA_CONTEXT_WINDOW },
            defaultMaxTokens: Math.min(entry.maxTokens ?? SINGLE_REQUEST_OUTPUT_CAP, SINGLE_REQUEST_OUTPUT_CAP),
            ...(reasoning ? { reasoning } : {}),
        };
    }
    async *stream(options) {
        const account = await this.options.tokens.defaultAccount();
        if (account === undefined) {
            throw new LlmError('Sign in to Google AI Ultra in Settings → Subscriptions.', 'MISSING_CREDENTIAL');
        }
        yield* this.streamAccount(options, account);
    }
    async *streamAccount(options, account) {
        const key = await this.options.tokens.resolveAccount(account);
        const active = this.cooldowns.active(key);
        if (active)
            throw googleAiUltraLlmError(active);
        const info = await this.resolveOwnModel(options.provider, options.model);
        const watchdog = idleWatchdog(options.signal, this.options.streamIdleTimeoutMs);
        const signal = watchdog.signal;
        const tokens = this.options.tokens;
        let session;
        let didRefresh = false;
        let rpmRetries = 0;
        let transientRetries = 0;
        try {
            const messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal);
            const body = JSON.stringify(googleInteractionsRequest(options, messages, info.defaultMaxTokens));
            session = await withAbortSignal(() => tokens.session(key), signal);
            for (;;) {
                const cooldown = this.cooldowns.active(key);
                if (cooldown)
                    throw googleAiUltraLlmError(cooldown);
                let emitted = false;
                try {
                    watchdog.pulse();
                    const response = await (this.options.fetchFn ?? proxiedFetch)(this.url, {
                        method: 'POST', redirect: 'error', signal, body,
                        headers: { Authorization: 'Bearer ' + session.accessToken, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
                    });
                    if (!response.ok) {
                        const error = await response.text().catch(() => '');
                        throw new GoogleRequestError(classifyGoogleAiUltraError(response.status, error, response.headers));
                    }
                    if (!response.body)
                        throw new LlmError('Google AI Ultra returned no stream', 'EMPTY_RESPONSE');
                    const stream = new GoogleInteractionsStream(error => {
                        throw new GoogleRequestError(classifyGoogleAiUltraError(undefined, error, response.headers));
                    });
                    for await (const frame of parseSse(response.body, () => watchdog.pulse())) {
                        if (frame.data.trim() === '[DONE]')
                            continue;
                        let payload;
                        try {
                            payload = JSON.parse(frame.data);
                        }
                        catch {
                            if (frame.event === 'error')
                                throw new GoogleRequestError(classifyGoogleAiUltraError(undefined, frame.data, response.headers));
                            throw new LlmError('Google AI Ultra returned a malformed stream event', 'TRANSPORT');
                        }
                        for (const chunk of stream.push(payload, frame.event)) {
                            emitted = true;
                            yield chunk;
                        }
                        if (stream.completed)
                            return;
                    }
                    signal.throwIfAborted();
                    throw new LlmError('Google stream ended before interaction.completed', 'TRANSPORT');
                }
                catch (error) {
                    signal.throwIfAborted();
                    if (!(error instanceof GoogleRequestError))
                        throw error;
                    const { decision } = error;
                    this.cooldowns.record(key, decision);
                    // A response that has begun streaming cannot be replayed safely.
                    if (!emitted) {
                        if (decision.kind === 'unauthorized' && !didRefresh) {
                            didRefresh = true;
                            session = await withAbortSignal(() => tokens.session(key, true), signal);
                            continue;
                        }
                        let ms;
                        if (decision.kind === 'rate_limited' && rpmRetries < 2) {
                            rpmRetries++;
                            ms = (decision.waitSeconds ?? 15) * 1000 + Math.random() * 2000;
                        }
                        else if (decision.kind === 'transient' && transientRetries < 2) {
                            ms = 2000 * 2 ** transientRetries++;
                        }
                        if (ms !== undefined) {
                            watchdog.pause();
                            await (this.options.delay ?? ((wait, abort) => sleep(wait, undefined, { signal: abort })))(ms, signal);
                            continue;
                        }
                    }
                    throw googleAiUltraLlmError(decision);
                }
            }
        }
        catch (error) {
            // Transport errors are surfaced without causes that might echo request headers.
            if (error instanceof LlmError && !signal.aborted)
                throw error;
            throw mapFetchFailure('Google AI Ultra', undefined, watchdog, options.signal);
        }
        finally {
            watchdog.stop();
        }
    }
}
