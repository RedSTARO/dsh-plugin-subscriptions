/** Public route namespace shared by the server catalog and client displays. */
export declare const ACCOUNT_MODEL_PREFIX = "~account:";
export declare function accountModelId(account: string, model: string): string;
/** Returns undefined for both bare wire IDs and malformed account routes. */
export declare function parseAccountModelId(id: string): {
    account: string;
    model: string;
} | undefined;
/** Keep source names distinct even when two accounts report the same identity. */
export declare function accountRouteLabels(entries: readonly {
    key: string;
    label: string;
}[]): Map<string, string>;
