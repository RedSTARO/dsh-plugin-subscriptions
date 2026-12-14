import { randomUUID } from 'node:crypto';
import {
    ApiKeyDiscoveryError, MAX_API_CATALOG_MODELS, baseApiModelIds, cleanApiModelName, containsApiKey, defaultApiModelIds, fetchApiKeyCatalog, isApiModelId,
} from './api-key-catalog.js';

export const API_KEY_RPC_PREFIX = 'subscriptions-api-keys.';
export const API_KEY_CREDENTIAL_RECORD = 'dsh-plugin-subscriptions/api-keys';
const CREDENTIAL_KEY = API_KEY_CREDENTIAL_RECORD;
export const OFFICIAL_API_URLS = Object.freeze({
    openai: 'https://api.openai.com/v1',
    claude: 'https://api.anthropic.com/v1',
    deepseek: 'https://api.deepseek.com/v1',
});
const OFFICIAL = OFFICIAL_API_URLS;
const BILLING = Object.freeze({
    openai: 'https://platform.openai.com/settings/organization/billing/overview',
    claude: 'https://platform.claude.com/settings/billing',
    deepseek: 'https://platform.deepseek.com/usage',
});
const ACTIONS = ['list', 'save', 'remove', 'default', 'balance', 'discover'];
const NO_STORE = { 'Cache-Control': 'no-store' };
const PROVIDERS = Object.keys(OFFICIAL);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_ACCOUNTS = 100;
const MAX_MODELS = 100;

class InputError extends Error {
    constructor(message, code = 'bad-request') {
        super(message);
        this.code = code;
    }
}

function object(value) {
    return value !== null && typeof value === 'object' &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function fields(value, allowed) {
    if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) {
        throw new InputError('Invalid request fields.');
    }
    return value;
}

function providerId(value) {
    if (!PROVIDERS.includes(value)) throw new InputError('Select a supported provider.');
    return value;
}

function accountId(value) {
    if (typeof value !== 'string' || !UUID.test(value)) throw new InputError('Invalid account ID.');
    return value;
}

function displayLabel(value) {
    if (typeof value !== 'string' || value.length > 120 || CONTROL.test(value) || !value.trim()) {
        throw new InputError('Enter a label of 1–120 characters.');
    }
    return value.trim();
}

function secretKey(value) {
    if (typeof value !== 'string' || value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) {
        throw new InputError('Enter a non-empty API key without spaces or control characters.');
    }
    return value;
}

function modelIds(value, limit = MAX_MODELS) {
    if (!Array.isArray(value) || value.length > limit) throw new InputError('Invalid model list.');
    const result = new Set();
    for (const model of value) {
        if (!isApiModelId(model)) throw new InputError('Model IDs must be non-empty, unreserved and contain no spaces or control characters.');
        result.add(model);
    }
    return [...result];
}

function catalogModels(value) {
    if (!Array.isArray(value) || value.length > MAX_API_CATALOG_MODELS) throw new InputError('Invalid model catalog.');
    const models = new Map();
    for (const entry of value) {
        const { id, name } = fields(entry, ['id', 'name']);
        const cleanName = cleanApiModelName(name);
        if (!isApiModelId(id) || (Object.hasOwn(entry, 'name') && cleanName === undefined)) throw new InputError('Invalid model catalog entry.');
        if (!models.has(id)) models.set(id, cleanName && cleanName !== id ? { id, name: cleanName } : { id });
    }
    return [...models.values()];
}

function previousModelIds(account) {
    const base = baseApiModelIds(account);
    return [...new Set([...(account.visibleModels ?? base), ...base, ...(account.knownModels ?? [])])].slice(0, MAX_API_CATALOG_MODELS);
}

function loopback(host) {
    return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function normalizeUrl(value, provider) {
    if (value === '') return OFFICIAL[provider];
    const fail = () => new InputError('Enter an HTTPS base URL (or loopback HTTP) without credentials, query, or fragment.');
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#]/u.test(value) || CONTROL.test(value)) throw fail();
    const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@')) throw fail();
    let url;
    try {
        url = new URL(value);
        decodeURIComponent(url.pathname);
    } catch {
        throw fail();
    }
    if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname)))) {
        throw fail();
    }
    const path = url.pathname.replace(/\/+$/, '');
    const official = OFFICIAL[provider];
    if (!path && official === `${url.origin}/v1`) return official;
    return `${url.origin}${path}`;
}

function wireProtocol(provider, value) {
    const choices = provider === 'openai' ? ['responses', 'chat-completions'] :
        provider === 'claude' ? ['messages'] : ['chat-completions'];
    if (value === undefined) return choices[0];
    if (!choices.includes(value)) throw new InputError('Invalid wire protocol for this provider.');
    return value;
}

function speedTiers(value, fallback) {
    const input = value === undefined ? {} : fields(value, ['fast', 'ultrafast']);
    const result = {};
    for (const tier of ['fast', 'ultrafast']) {
        const token = Object.hasOwn(input, tier) ? input[tier] : fallback[tier];
        if (typeof token !== 'string' || token.length > 120 || CONTROL.test(token) || (token !== '' && !token.trim())) {
            throw new InputError('Invalid speed tier. Use an empty string to disable it.');
        }
        result[tier] = token;
    }
    return result;
}

function tierDefaults(provider, baseURL) {
    return baseURL === OFFICIAL[provider] ? { fast: 'fast', ultrafast: 'ultrafast' } : { fast: '', ultrafast: '' };
}

function containsSecret(text, key) {
    return text === key || (key.length >= 8 && text.includes(key));
}

function verifyMetadata(accounts, extraFields = [], priorKey = undefined) {
    const keys = new Set(accounts.map(account => account.apiKey));
    if (priorKey !== undefined) keys.add(priorKey);
    for (const account of accounts) {
        const { label, baseURL, models, speedTiers, visibleModels, catalog, knownModels } = account;
        const decodedURL = decodeURIComponent(baseURL);
        const urlParts = decodeURIComponent(new URL(baseURL).pathname).split('/');
        const modelMetadata = (catalog ?? []).flatMap(({ id, name }) => name === undefined ? [id] : [id, name]);
        const publicStrings = [label, baseURL, decodedURL, ...urlParts, ...models, ...(visibleModels ?? []), ...modelMetadata,
            ...(knownModels ?? []), ...Object.values(speedTiers)];
        for (const key of keys) {
            if (publicStrings.some(text => containsApiKey(text, key))) {
                throw new InputError('Do not put an API key into public account fields.');
            }
        }
    }
    // Also check the original URL (before normalization can strip parts of it).
    for (const key of keys) {
        if (extraFields.some(text => containsApiKey(text, key))) {
            throw new InputError('Do not put an API key into public account fields.');
        }
    }
}

function decodeRecord(record) {
    if (record === undefined) return { accounts: [], defaults: {} };
    try {
        const payload = record.payload;
        if (record.kind !== 'grant' || !object(payload) || payload.version !== 1 ||
            !Array.isArray(payload.accounts) || payload.accounts.length > MAX_ACCOUNTS || !object(payload.defaults)) {
            throw new Error();
        }
        const accounts = payload.accounts.map(account => {
            if (!object(account) || !object(account.speedTiers) || !Object.hasOwn(account.speedTiers, 'fast') ||
                !Object.hasOwn(account.speedTiers, 'ultrafast')) throw new Error();
            const provider = providerId(account.provider);
            const baseURL = normalizeUrl(account.baseURL, provider);
            if (baseURL !== account.baseURL || account.wire === undefined) throw new Error();
            return {
                id: accountId(account.id), provider, label: displayLabel(account.label), apiKey: secretKey(account.apiKey),
                baseURL, wire: wireProtocol(provider, account.wire), models: modelIds(account.models),
                speedTiers: speedTiers(account.speedTiers),
                ...(account.replayId === undefined ? {} : { replayId: accountId(account.replayId) }),
                ...(account.catalog === undefined ? {} : { catalog: catalogModels(account.catalog) }),
                ...(account.visibleModels === undefined ? {} : { visibleModels: modelIds(account.visibleModels, MAX_API_CATALOG_MODELS) }),
                ...(account.knownModels === undefined ? {} : { knownModels: modelIds(account.knownModels, MAX_API_CATALOG_MODELS) }),
            };
        });
        if (new Set(accounts.map(account => account.id)).size !== accounts.length) throw new Error();
        const defaults = {};
        for (const [provider, id] of Object.entries(payload.defaults)) {
            if (!PROVIDERS.includes(provider) || !accounts.some(account => account.provider === provider && account.id === id)) {
                throw new Error();
            }
            defaults[provider] = id;
        }
        if (accounts.some(account => !Object.hasOwn(defaults, account.provider))) throw new Error();
        verifyMetadata(accounts);
        return { accounts, defaults };
    } catch {
        // Do not surface credential-provider errors/values or overwrite an unrecognized record.
        throw new Error('Invalid stored API-key record.');
    }
}

function publicView({ accounts, defaults }) {
    return { accounts: accounts.map(({ id, provider, label, baseURL, wire, models, speedTiers, catalog, visibleModels }) => ({
        id, provider, label, baseURL, wire, models, speedTiers, isDefault: defaults[provider] === id,
        modelCandidates: [...new Set([...(catalog ?? []).map(model => model.id), ...models, ...defaultApiModelIds(provider)])],
        ...(catalog === undefined ? {} : { catalog }), ...(visibleModels === undefined ? {} : { visibleModels }),
    })) };
}

function findAccount(accounts, id) {
    const account = accounts.find(account => account.id === id);
    if (!account) throw new InputError('API-key account not found.', 'not-found');
    return account;
}

/** Host-only access to keys. Every read uses the current credential record. */
export class ApiKeyStore {
    #credentials;

    constructor(credentials) {
        this.#credentials = credentials;
    }

    async read() {
        return decodeRecord(await this.#credentials.readRecord(CREDENTIAL_KEY));
    }

    async list() {
        return publicView(await this.read());
    }

    async #mutate(mutate) {
        const record = await this.#credentials.modifyRecord(CREDENTIAL_KEY, async current => {
            const state = decodeRecord(current);
            mutate(state);
            return { kind: 'grant', payload: { version: 1, ...state } };
        });
        return publicView(decodeRecord(record));
    }

    async save(payload) {
        const input = fields(payload, ['id', 'provider', 'label', 'apiKey', 'baseURL', 'wire', 'models', 'speedTiers', 'catalog', 'visibleModels']);
        const provider = providerId(input.provider);
        const id = Object.hasOwn(input, 'id') ? accountId(input.id) : randomUUID();
        const label = displayLabel(input.label);
        const models = modelIds(input.models);
        const catalogDraft = Object.hasOwn(input, 'catalog') ? catalogModels(input.catalog) : undefined;
        const visibilityDraft = Object.hasOwn(input, 'visibleModels')
            ? (input.visibleModels === null ? null : modelIds(input.visibleModels, MAX_API_CATALOG_MODELS)) : undefined;
        const newKey = Object.hasOwn(input, 'apiKey') ? secretKey(input.apiKey) : undefined;
        const newBase = Object.hasOwn(input, 'baseURL') ? normalizeUrl(input.baseURL, provider) : undefined;
        return this.#mutate(({ accounts, defaults }) => {
            const previous = Object.hasOwn(input, 'id') ? findAccount(accounts, id) : undefined;
            if (previous && previous.provider !== provider) throw new InputError('The account provider cannot be changed.');
            if (!previous && accounts.length >= MAX_ACCOUNTS) throw new InputError('Too many API-key accounts.');
            const apiKey = newKey ?? previous?.apiKey;
            if (apiKey === undefined) throw new InputError('Enter an API key for this account.');
            const baseURL = newBase ?? previous?.baseURL ?? OFFICIAL[provider];
            if (previous && newKey === undefined && new URL(previous.baseURL).origin !== new URL(baseURL).origin) {
                throw new InputError('Re-enter the API key when changing the base URL origin.', 'key-required');
            }
            const wire = wireProtocol(provider, input.wire ?? previous?.wire);
            if (Object.hasOwn(input, 'wire') && input.wire == null) throw new InputError('Invalid wire protocol.');
            const sameOrigin = previous && new URL(previous.baseURL).origin === new URL(baseURL).origin;
            const sameOfficialMode = previous && (previous.baseURL === OFFICIAL[provider]) === (baseURL === OFFICIAL[provider]);
            const speeds = speedTiers(input.speedTiers, sameOrigin && sameOfficialMode ? previous.speedTiers : tierDefaults(provider, baseURL));
            const sameEndpoint = previous?.baseURL === baseURL && previous.wire === wire;
            const sameTarget = sameEndpoint && previous.apiKey === apiKey;
            // An opaque revision invalidates provider-private replay on key/endpoint changes.
            const replayId = sameTarget ? (previous.replayId ?? id) : randomUUID();
            const catalog = catalogDraft ?? (sameTarget ? previous.catalog : undefined);
            const visibleModels = visibilityDraft === null ? undefined : (visibilityDraft ?? previous?.visibleModels);
            const recordModelHistory = sameEndpoint && (!sameTarget || catalogDraft !== undefined || visibilityDraft !== undefined
                || models.length !== previous.models.length || models.some((model, index) => model !== previous.models[index]));
            const knownModels = recordModelHistory ? previousModelIds(previous) : sameEndpoint ? previous.knownModels : undefined;
            const account = { id, provider, label, apiKey, baseURL, wire, models, speedTiers: speeds, replayId,
                ...(catalog === undefined ? {} : { catalog }), ...(visibleModels === undefined ? {} : { visibleModels }),
                ...(knownModels === undefined ? {} : { knownModels }),
            };
            const extraFields = newBase === undefined ? [] : [input.baseURL];
            if (previous) accounts[accounts.indexOf(previous)] = account;
            else accounts.push(account);
            // During rotation, the prior key must not be copied into a public field either.
            verifyMetadata(accounts, extraFields, previous?.apiKey);
            if (!Object.hasOwn(defaults, provider)) defaults[provider] = id;
        });
    }

    async remove(id) {
        accountId(id);
        return this.#mutate(({ accounts, defaults }) => {
            const account = findAccount(accounts, id);
            accounts.splice(accounts.indexOf(account), 1);
            const provider = account.provider;
            if (defaults[provider] !== id) return;
            const next = accounts.find(candidate => candidate.provider === provider);
            if (next) defaults[provider] = next.id;
            else delete defaults[provider];
        });
    }

    async setDefault(id) {
        accountId(id);
        return this.#mutate(({ accounts, defaults }) => {
            const account = findAccount(accounts, id);
            defaults[account.provider] = id;
        });
    }
}

function parseBalance(data, key) {
    const amount = value => {
        if (typeof value !== 'string' || value.length > 64 || !/^-?\d+(?:\.\d+)?$/.test(value) || containsSecret(value, key)) {
            throw new Error();
        }
        return value;
    };
    if (!object(data) || typeof data.is_available !== 'boolean' || !Array.isArray(data.balance_infos) || data.balance_infos.length > 64) {
        throw new Error();
    }
    const balances = data.balance_infos.map(info => {
        if (!object(info) || typeof info.currency !== 'string' || !/^[A-Z]{3}$/.test(info.currency) || containsSecret(info.currency, key)) {
            throw new Error();
        }
        return {
            currency: info.currency, total: amount(info.total_balance),
            ...(info.granted_balance === undefined ? {} : { granted: amount(info.granted_balance) }),
            ...(info.topped_up_balance === undefined ? {} : { toppedUp: amount(info.topped_up_balance) }),
        };
    });
    return { status: 'available', available: data.is_available, balances, checkedAt: Date.now() };
}

async function balance(store, id, signal, fetchFn) {
    const account = findAccount((await store.read()).accounts, id);
    if (account.provider !== 'deepseek' || account.baseURL !== OFFICIAL.deepseek) {
        return { status: 'unsupported', url: BILLING[account.provider] };
    }
    try {
        const timeout = AbortSignal.timeout(10_000);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        requestSignal.throwIfAborted();
        const response = await fetchFn('https://api.deepseek.com/user/balance', {
            method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${account.apiKey}` },
            redirect: 'error', signal: requestSignal,
        });
        if (!response.ok || response.redirected) {
            await response.body?.cancel();
            throw new Error();
        }
        return parseBalance(await response.json(), account.apiKey);
    } catch {
        // A transport or upstream error can include request secrets or response text.
        throw new InputError('Could not check the DeepSeek balance.', 'balance-unavailable');
    }
}

/** Preview an owner-supplied draft without changing the credential record. */
async function discover(store, payload, signal, fetchFn) {
    const input = fields(payload, ['id', 'provider', 'baseURL', 'apiKey', 'wire']);
    const provider = providerId(input.provider);
    const id = Object.hasOwn(input, 'id') ? accountId(input.id) : undefined;
    const key = Object.hasOwn(input, 'apiKey') ? secretKey(input.apiKey) : undefined;
    const url = Object.hasOwn(input, 'baseURL') ? normalizeUrl(input.baseURL, provider) : undefined;
    if (Object.hasOwn(input, 'wire')) wireProtocol(provider, input.wire);
    const { accounts } = await store.read();
    const previous = id === undefined ? undefined : findAccount(accounts, id);
    if (previous && previous.provider !== provider) throw new InputError('The account provider cannot be changed.');
    const baseURL = url ?? previous?.baseURL ?? OFFICIAL[provider];
    const apiKey = key ?? previous?.apiKey;
    if (apiKey === undefined) throw new InputError('Enter an API key before fetching models.', 'key-required');
    if (previous && key === undefined && new URL(previous.baseURL).origin !== new URL(baseURL).origin) {
        throw new InputError('Re-enter the API key when changing the base URL origin.', 'key-required');
    }
    const redactKeys = accounts.map(account => account.apiKey);
    // Reject keys in URLs before the draft can send credentials or expose them in a request path.
    const portions = [baseURL, input.baseURL ?? '', ...decodeURIComponent(new URL(baseURL).pathname).split('/')];
    if ([...redactKeys, apiKey].some(secret => portions.some(part => containsApiKey(part, secret)))) {
        throw new InputError('Do not put an API key into the base URL.');
    }
    return fetchApiKeyCatalog({ provider, baseURL, apiKey }, { signal, fetchFn, redactKeys });
}

function failure(code, message) {
    return { ok: false, error: { code, message, details: {} } };
}

async function dispatch(store, action, payload, signal, fetchFn) {
    try {
        let value;
        if (action === 'list') {
            fields(payload, []);
            value = await store.list();
        } else if (action === 'save') {
            value = await store.save(payload);
        } else if (action === 'discover') {
            value = await discover(store, payload, signal, fetchFn);
        } else {
            const id = accountId(fields(payload, ['id']).id);
            if (action === 'remove') value = await store.remove(id);
            else if (action === 'default') value = await store.setDefault(id);
            else value = await balance(store, id, signal, fetchFn);
        }
        return { ok: true, value };
    } catch (error) {
        if (error instanceof InputError || error instanceof ApiKeyDiscoveryError) return failure(error.code, error.message);
        return failure('internal', 'Could not complete the API-key operation.');
    }
}

function apiKeyRoute(action, store, fetchFn) {
    const method = `${API_KEY_RPC_PREFIX}${action}`;
    return {
        path: `/api/${method}`,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
            const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
            if (type !== 'application/json') {
                return new Response('Content type must be application/json.', { status: 415, headers: NO_STORE });
            }
            let envelope;
            try { envelope = await request.json(); }
            catch { /* Return a fixed error; parser diagnostics can include submitted values. */ }
            if (!object(envelope) || envelope.type !== 'client-request' || envelope.method !== method ||
                typeof envelope.rpcId !== 'string' || !envelope.rpcId || envelope.rpcId.length > 256 ||
                !Object.hasOwn(envelope, 'payload')) {
                return new Response('Invalid RPC request.', { status: 400, headers: NO_STORE });
            }
            const result = await dispatch(store, action, envelope.payload, request.signal, fetchFn);
            // Only the transport correlation ID is reflected; no submitted payload or error detail.
            return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result }, { headers: NO_STORE });
        },
    };
}

/** Owner Web Settings RPC on authenticated Connection routes; no agent Tool exposes these operations. */
export function installApiKeyRpc(ctx, store, { fetchFn = globalThis.fetch } = {}) {
    ctx.inject(['connection'], ctx => {
        const connection = ctx.connection;
        // Gateway owns the single shared-channel interceptor. Mount exact routes instead.
        for (const action of ACTIONS) {
            ctx.effect(() => connection.fetch.register(apiKeyRoute(action, store, fetchFn)),
                `dsh-plugin-subscriptions: ${API_KEY_RPC_PREFIX}${action}`);
        }
    });
}
