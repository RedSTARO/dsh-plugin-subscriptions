import { accountModelId, accountRouteLabels, parseAccountModelId } from './account-model-id.js';
import { baseApiModelIds } from './api-key-catalog.js';
import { OFFICIAL_API_URLS } from './api-key-store.js';

export const API_ROUTES = Object.freeze({ openai: 'openai-api', claude: 'claude-api', deepseek: 'deepseek-api' });
const ULTRAFAST_MODELS = /^(?:gpt-6\.2-(?:astra|sol)|gpt-6-astra|gpt-6\.1-sol)(?:-\d{4}-\d{2}-\d{2})?$/;
const FAST_MODELS = /^(?:gpt-6\.2-(?:astra|sol)|gpt-6\.1-(?:sol|terra)|gpt-6-(?:astra|sol|luna)|gpt-5\.6-(?:sol|terra|luna)|gpt-5\.5|gpt-5\.4|gpt-5\.2|gpt-5\.1|gpt-5|gpt-4\.1|gpt-4o|o3)(?:-\d{4}-\d{2}-\d{2})?$/;
const SPEED_PREFIX = '~speed:';
const SPEEDS = ['standard', 'fast', 'ultrafast'];
const SPEED_LABELS = { fast: 'Fast', ultrafast: 'Ultrafast' };

export function isOfficialApi(account) {
    return account.baseURL === OFFICIAL_API_URLS[account.provider];
}

function visibleIds(account) {
    return account.visibleModels ?? baseApiModelIds(account);
}

/** A display filter does not revoke a model from an existing conversation. */
function suppliesModel(account, model) {
    return (account.visibleModels?.includes(model) ?? false)
        || baseApiModelIds(account).includes(model) || (account.knownModels?.includes(model) ?? false);
}

/** null means this tier cannot be requested, undefined means omit service_tier. */
export function serviceTier(account, model, speed) {
    if (speed === 'standard') return account.provider === 'openai' && isOfficialApi(account) ? 'default' : undefined;
    if (account.provider !== 'openai') return null;
    const tier = account.speedTiers?.[speed];
    if (!tier) return null;
    if (!isOfficialApi(account)) return tier;
    if (speed === 'fast') return (tier === 'fast' || tier === 'priority') && FAST_MODELS.test(model) ? tier : null;
    return tier === 'ultrafast' && account.wire === 'responses' && ULTRAFAST_MODELS.test(model) ? tier : null;
}

export function apiModelId(model, speed = 'standard', account) {
    const id = speed === 'standard' ? model : `${SPEED_PREFIX}${speed}:${encodeURIComponent(model)}`;
    return account === undefined ? id : accountModelId(account, id);
}

export function parseApiModelId(id) {
    const pinned = parseAccountModelId(id);
    if (id.startsWith('~account:') && pinned === undefined) return;
    const inner = pinned?.model ?? id;
    if (!inner || !inner.startsWith(SPEED_PREFIX)) return inner ? { model: inner, speed: 'standard', account: pinned?.account } : undefined;
    const match = /^~speed:(fast|ultrafast):([^:]+)$/.exec(inner);
    if (match === null) return;
    try {
        const model = decodeURIComponent(match[2]);
        if (model && apiModelId(model, match[1], pinned?.account) === id) return { model, speed: match[1], account: pinned?.account };
    } catch { /* invalid alias */ }
}

function orderedAccounts(state, provider) {
    const preferred = state.defaults[provider];
    return state.accounts.filter(account => account.provider === provider)
        .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
}

/** Never fail over a pinned route or send history to a different upstream. */
export function accountCandidates(state, provider, route) {
    if (route === undefined) return [];
    const { model, speed, account: id } = route;
    const candidates = orderedAccounts(state, provider).filter(account => (id === undefined || account.id === id)
        && suppliesModel(account, model) && serviceTier(account, model, speed) !== null);
    const first = candidates[0];
    if (!first || id !== undefined) return candidates;
    const tier = serviceTier(first, model, speed);
    return candidates.filter(account => account.baseURL === first.baseURL && account.wire === first.wire
        && serviceTier(account, model, speed) === tier);
}

function modelTitles(account) {
    const titles = new Map((account.catalog ?? []).map(({ id, name }) => [id, name ?? id]));
    for (const id of visibleIds(account)) if (!titles.has(id)) titles.set(id, id);
    const counts = new Map();
    for (const title of titles.values()) counts.set(title, (counts.get(title) ?? 0) + 1);
    // Distinguish e.g. separate snapshots that share a provider display name.
    // Also avoid a collision between a title and another model's wire ID.
    for (const [id, title] of titles) if (counts.get(title) > 1 || title !== id && titles.has(title)) titles.set(id, id);
    return titles;
}

function modelName(titles, model, speed) {
    const title = titles.get(model) ?? model;
    return speed === 'standard' ? title : `${title} (${SPEED_LABELS[speed]})`;
}

function accountLabels(accounts) {
    // A trailing middle dot in an alias can otherwise create a delimiter once
    // we append ` · Model`. Preserve the glyph while avoiding an exact split.
    return accountRouteLabels(accounts.map(({ id, label }) => ({ key: id, label: label.replace(/ ·/g, '\u00a0·') })));
}

export function apiModelName(state, provider, route, account) {
    const name = modelName(modelTitles(account), route.model, route.speed);
    if (route.account === undefined) return name;
    const label = accountLabels(orderedAccounts(state, provider)).get(route.account);
    return label ? `${label} · ${name}` : name;
}

const EFFORTS = {
    'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-6.1-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-sonnet-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-haiku-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'deepseek-flash': ['none', 'low', 'high', 'max'],
    'deepseek-v4-pro': ['none', 'low', 'high', 'max'],
};
const CONTEXT = {
    'gpt-6.2-sol': 1050000, 'gpt-6.2-astra': 1050000, 'gpt-6.1-sol': 1050000, 'gpt-6-astra': 1050000,
    'claude-sonnet-5-5': 1000000, 'claude-opus-5-5': 1000000, 'claude-haiku-5-5': 1000000,
    'deepseek-flash': 1000000, 'deepseek-v4-pro': 1000000,
};
export function modelCapabilities(account, model) {
    const official = isOfficialApi(account);
    const image = account.provider === 'claude' ? /^claude-/.test(model)
        : account.provider === 'openai' ? /^(?:gpt-6|gpt-5|gpt-4o|gpt-4\.1)/.test(model)
        : /^deepseek-(?:v4-)?flash$/.test(model);
    const contextWindow = official && Object.hasOwn(CONTEXT, model) ? CONTEXT[model] : undefined;
    const efforts = official && Object.hasOwn(EFFORTS, model) && !(account.provider === 'openai' && account.wire !== 'responses') ? EFFORTS[model] : undefined;
    return {
        inputModalities: image ? ['text', 'image'] : ['text'],
        ...(contextWindow ? { context: { contextWindow } } : {}),
        ...(efforts ? { reasoning: { efforts: efforts.map(id => ({ id, name: id.toUpperCase() })) } } : {}),
    };
}

export function listApiModels(state, provider) {
    const route = API_ROUTES[provider];
    const accounts = orderedAccounts(state, provider);
    const labels = accountLabels(accounts);
    const rows = [];
    for (const account of accounts) {
        const titles = modelTitles(account);
        for (const model of new Set(visibleIds(account))) {
            const { inputModalities } = modelCapabilities(account, model);
            for (const speed of SPEEDS) {
                if (serviceTier(account, model, speed) === null) continue;
                // Unpinned IDs remain callable for existing sessions but are not
                // advertised: choosing a row must always choose a concrete account.
                // The account-aware picker reads the first delimiter as the heading boundary.
                rows.push({
                    provider: route, id: apiModelId(model, speed, account.id),
                    name: `${labels.get(account.id)} · ${modelName(titles, model, speed)}`,
                    inputModalities, badge: { text: { en: 'API key', zh: 'API 密钥' }, tone: 'neutral' },
                });
            }
        }
    }
    return rows;
}
