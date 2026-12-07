/** The model editor owns everything except the separately managed accounts. */
export function mergeLatestAccounts(draft, latest) {
    const { accounts: _stale, ...settings } = draft;
    return { ...settings, ...(latest.accounts === undefined ? {} : { accounts: latest.accounts }) };
}
/** Only touched accounts replace their latest preferences; other settings survive. */
export function mergeAccountChanges(latest, changes) {
    return { ...latest, accounts: { ...latest.accounts, ...changes } };
}
