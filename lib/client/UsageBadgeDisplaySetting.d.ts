import type { SubscriptionsKey } from './locales.js';
type Translate = (key: SubscriptionsKey, params?: Record<string, unknown>) => string;
/** Browser-local display preference; never changes provider or account settings. */
export declare function UsageBadgeDisplaySetting({ t, onOpenUsageDashboard }: {
    t: Translate;
    /** Opens the sidebar dashboard page; absent while already rendered inside it. */
    onOpenUsageDashboard?: (() => void) | undefined;
}): import("react").JSX.Element;
export {};
