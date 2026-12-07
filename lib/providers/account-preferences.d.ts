import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { ProviderId } from '../auth/store.js';
import type { ProviderSettingsStore } from '../provider-settings.js';
import type { AccountAwareAdapter } from './accounts.js';
import type { PoolAdapter } from './pool.js';
interface Options {
    provider: ProviderId;
    adapter: AccountAwareAdapter;
    settings: ProviderSettingsStore;
    /** Connected accounts, with the configured default first. */
    accounts: () => Promise<readonly {
        key: string;
        label: string;
    }[]>;
    pool: () => PoolAdapter | undefined;
    /** Per-account discovery bound (defaults to {@link DISCOVERY_TIMEOUT_MS}; tests shorten it). */
    discoveryTimeoutMs?: number;
}
/** Lists and routes each account/model independently while preserving configured tiers. */
export declare class AccountPreferencesAdapter extends LlmAdapter {
    private readonly options;
    constructor(options: Options);
    providerInfo(provider: string): LlmProviderInfo;
    providerRetryPolicy(provider: string): import("@deepseek-ai/dsh-llm").ResolvedRetryPolicy | undefined;
    private models;
    private requireModel;
    private missingAccount;
    private labels;
    /** Only explicit tiers still honor saved restrictions on pool membership. */
    poolMember(): AccountAwareAdapter;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    private dispatchAccount;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
export {};
