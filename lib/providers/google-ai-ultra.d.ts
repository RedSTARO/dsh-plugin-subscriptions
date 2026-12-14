import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment';
import type { GoogleAiUltraSession } from '../auth/store.js';
import type { AccountAwareAdapter, AccountTokenManager } from './accounts.js';
import type { FetchFn, ModelEntry } from './common.js';
import { GoogleAllowanceCooldowns } from './google-ai-ultra-errors.js';
export declare function googleInteractionsUrl(baseURL?: string): string;
interface Options {
    models: readonly ModelEntry[];
    tokens: Pick<AccountTokenManager<GoogleAiUltraSession>, 'session' | 'defaultAccount' | 'resolveAccount'>;
    streamIdleTimeoutMs: number;
    baseURL?: string;
    fetchFn?: FetchFn;
    resolveAttachments?: () => AttachmentStore | undefined;
    defaultEffortOf?: (model: string) => string | undefined;
    cooldowns?: GoogleAllowanceCooldowns;
    delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export declare class GoogleAiUltraAdapter extends LlmAdapter implements AccountAwareAdapter {
    private readonly options;
    private readonly url;
    private readonly cooldowns;
    constructor(options: Options);
    providerInfo(provider: string): LlmProviderInfo;
    providerRetryPolicy(): {
        mode: "normal";
        maxRetries: number;
        retryableCodes: never[];
        initialDelayMs: number;
        maxDelayMs: number;
        jitterRatio: number;
    };
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    listOwnModels(provider: string): Promise<readonly LlmModelInfo[]>;
    clearAccountCatalog(): void;
    resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    resolveOwnModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk>;
}
export {};
