/** The metadata route only reads models; it never sends a chat request. */
export const MAX_API_CATALOG_MODELS = 500;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 10;
const MAX_SCANNED_ROWS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
const MODEL_NAME_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const UPSTREAM_URL = /(?:\b(?:https?|wss?):\/\/|^\/\/)/i;
const BUILTIN_MODELS = Object.freeze({
    openai: Object.freeze(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra']),
    claude: Object.freeze(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']),
    deepseek: Object.freeze(['deepseek-flash', 'deepseek-v4-pro']),
});

export function defaultApiModelIds(provider) {
    return Object.hasOwn(BUILTIN_MODELS, provider) ? BUILTIN_MODELS[provider] : [];
}

export function baseApiModelIds(account) {
    return account.models.length ? account.models : account.catalog?.length ? account.catalog.map(({ id }) => id) : defaultApiModelIds(account.provider);
}

export function isApiModelId(value) {
    return typeof value === 'string' && MODEL_ID.test(value) && !/^(?:~speed:|~account:|~pool:)/.test(value);
}

export function cleanApiModelName(value) {
    if (typeof value !== 'string' || value.length > 200 || MODEL_NAME_CONTROL.test(value)) return undefined;
    const name = value.trim();
    return name && !UPSTREAM_URL.test(decodedText(name)) ? name : undefined;
}

/** Detect the original key, whether it is the entire field or embedded in a longer string. */
export function containsApiKey(value, key) {
    if (!key) return false;
    if (value === key || (key.length >= 8 && value.includes(key))) return true;
    if (!value.includes('%')) return false;
    try {
        const decoded = decodeURIComponent(value);
        return decoded === key || (key.length >= 8 && decoded.includes(key));
    } catch { return false; }
}

function decodedText(value) {
    if (!value.includes('%')) return value;
    try { return decodeURIComponent(value); } catch { return value; }
}

/** Keep the whole deadline effective even if an injected fetch or body ignores its signal. */
async function withinSignal(signal, work) {
    signal.throwIfAborted();
    let abort;
    const untilAbort = new Promise((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
    });
    try {
        return await Promise.race([Promise.resolve().then(work), untilAbort]);
    } finally {
        signal.removeEventListener('abort', abort);
    }
}

async function readPage(response, signal) {
    const contentLength = response.headers.get('content-length');
    if (!response.ok || response.redirected || (contentLength !== null && Number(contentLength) > MAX_PAGE_BYTES)) {
        void response.body?.cancel().catch(() => {});
        throw new ApiKeyDiscoveryError(!response.redirected && (response.status === 401 || response.status === 403));
    }
    if (!response.body) throw new Error();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    let done = false;
    try {
        for (;;) {
            signal.throwIfAborted();
            const next = await reader.read();
            done = next.done;
            if (done) break;
            bytes += next.value.byteLength;
            if (bytes > MAX_PAGE_BYTES) throw new Error();
            text += decoder.decode(next.value, { stream: true });
        }
        signal.throwIfAborted();
        const parsed = JSON.parse(text + decoder.decode());
        if (!Array.isArray(parsed?.data)) throw new Error();
        return parsed;
    } finally {
        if (!done) void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export class ApiKeyDiscoveryError extends Error {
    constructor(auth = false) {
        super(auth ? 'The model catalog endpoint rejected the API key.'
            : 'Could not fetch the model list. Check whether the endpoint serves a models list.');
        this.code = auth ? 'catalog-auth' : 'catalog-unavailable';
    }
}

/** Query a validated connection draft, returning only bounded and sanitized model IDs and names. */
export async function fetchApiKeyCatalog(account, { fetchFn = globalThis.fetch, signal, redactKeys = [] } = {}) {
    const { provider, baseURL, apiKey } = account;
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const secrets = [...new Set([...redactKeys, apiKey])];
    const unsafe = value => UPSTREAM_URL.test(decodedText(value)) || secrets.some(key => containsApiKey(value, key));
    const claude = provider === 'claude';
    const headers = claude ? {
        accept: 'application/json', 'x-api-key': apiKey,
        'anthropic-version': baseURL === 'https://api.anthropic.com/v1' ? '2026-10-21' : '2023-06-01',
    } : { accept: 'application/json', authorization: `Bearer ${apiKey}` };
    const models = new Map();
    const cursorIds = new Set();
    let afterId;
    let scanned = 0;
    try {
        for (let index = 0; index < MAX_PAGES; index += 1) {
            requestSignal.throwIfAborted();
            const url = new URL(`${baseURL}/models`);
            if (afterId !== undefined) url.searchParams.set('after_id', afterId);
            const page = await withinSignal(requestSignal, async () => readPage(
                await fetchFn(url.href, { method: 'GET', headers, redirect: 'error', signal: requestSignal }), requestSignal,
            ));
            for (const entry of page.data) {
                if (++scanned > MAX_SCANNED_ROWS) return { models: [...models.values()], truncated: true };
                const id = entry?.id;
                if (!isApiModelId(id) || unsafe(id) || entry.lifecycle === 'retired') continue;
                if (models.has(id)) continue;
                if (models.size >= MAX_API_CATALOG_MODELS) return { models: [...models.values()], truncated: true };
                const name = cleanApiModelName(entry.display_name) ?? cleanApiModelName(entry.name);
                models.set(id, name && name !== id && !unsafe(name) ? { id, name } : { id });
            }
            if (!claude || page.has_more !== true) return { models: [...models.values()], truncated: false };
            const cursor = page.last_id;
            // Reconstruct the only allowed query parameter. Never follow upstream links.
            if (scanned >= MAX_SCANNED_ROWS || models.size >= MAX_API_CATALOG_MODELS || !isApiModelId(cursor) || unsafe(cursor) || cursorIds.has(cursor)) {
                return { models: [...models.values()], truncated: true };
            }
            cursorIds.add(cursor);
            afterId = cursor;
        }
        return { models: [...models.values()], truncated: true };
    } catch (error) {
        // Never return HTTP bodies, exception causes, URLs or headers; gateways can echo keys.
        throw new ApiKeyDiscoveryError(error instanceof ApiKeyDiscoveryError && error.code === 'catalog-auth');
    }
}
