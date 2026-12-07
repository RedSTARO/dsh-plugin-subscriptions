import type { AccountPreferences, ProviderPreferences } from '../provider-settings.js';
export interface AccountCatalogRow {
    key: string;
    label: string;
    models: {
        id: string;
        name: string;
    }[];
    unavailable?: boolean;
}
/** The model editor owns everything except the separately managed accounts. */
export declare function mergeLatestAccounts(draft: ProviderPreferences, latest: ProviderPreferences): ProviderPreferences;
/** Only touched accounts replace their latest preferences; other settings survive. */
export declare function mergeAccountChanges(latest: ProviderPreferences, changes: Record<string, AccountPreferences>): ProviderPreferences;
