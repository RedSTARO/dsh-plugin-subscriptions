/** Public route namespace shared by the server catalog and client displays. */
export const ACCOUNT_MODEL_PREFIX = '~account:';
export const POOL_MODEL_PREFIX = '~pool:';
export function accountModelId(account, model) {
    return `${ACCOUNT_MODEL_PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(model)}`;
}
export function poolModelId(model) {
    return `${POOL_MODEL_PREFIX}${encodeURIComponent(model)}`;
}
/** Returns undefined for both bare wire IDs and malformed pool routes. */
export function parsePoolModelId(id) {
    if (!id.startsWith(POOL_MODEL_PREFIX))
        return undefined;
    const raw = id.slice(POOL_MODEL_PREFIX.length);
    if (!raw || raw.includes(':'))
        return undefined;
    try {
        const model = decodeURIComponent(raw);
        if (model && !model.startsWith(ACCOUNT_MODEL_PREFIX) && !model.startsWith(POOL_MODEL_PREFIX) && poolModelId(model) === id)
            return model;
    }
    catch { /* malformed encoding */ }
    return undefined;
}
/** Returns undefined for both bare wire IDs and malformed account routes. */
export function parseAccountModelId(id) {
    if (!id.startsWith(ACCOUNT_MODEL_PREFIX))
        return undefined;
    const parts = id.slice(ACCOUNT_MODEL_PREFIX.length).split(':');
    if (parts.length !== 2)
        return undefined;
    try {
        const account = decodeURIComponent(parts[0]);
        const model = decodeURIComponent(parts[1]);
        if (account && model && accountModelId(account, model) === id)
            return { account, model };
    }
    catch { /* malformed encoding */ }
    return undefined;
}
/** Keep source names distinct even when two accounts report the same identity. */
export function accountRouteLabels(entries) {
    // The picker splits at the first exact ' · ' delimiter. Keep it out of the alias.
    const labels = entries.map(({ key, label }) => ({ key, label: (label.trim() || key).replaceAll(' · ', ' ·\u00a0') }));
    const counts = new Map();
    for (const { label } of labels)
        counts.set(label, (counts.get(label) ?? 0) + 1);
    const used = new Set(counts.keys());
    const result = new Map();
    // Default account changes can reorder the list but must not swap these labels.
    for (const { key, label } of labels.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
        let name = label;
        if (counts.get(label) > 1) {
            let index = 1;
            while (used.has(name))
                name = `${label} (${index++})`;
            used.add(name);
        }
        result.set(key, name);
    }
    return result;
}
