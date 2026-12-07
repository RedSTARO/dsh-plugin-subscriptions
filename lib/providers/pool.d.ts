/**
 * Routes explicitly configured tiers, not individual account models. Member
 * selection is sticky per session (so prompt caches survive) and optionally
 * quota-aware; failures fail over to the next member as long as no stream
 * content chunk has been emitted (leading usage remains buffered).
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { ProviderId } from '../auth/store.js';
import type { AccountAwareAdapter } from './accounts.js';
import type { PoolMemberRef } from './pool-family.js';
import { PoolHealthRegistry } from './pool-health.js';
import type { PoolUsageTracker } from './pool-usage.js';
/** Member-selection strategy: plain priority failover or quota-aware scheduling. */
export type PoolStrategy = 'priority' | 'quota_aware' | 'quota_normalized';
export interface PoolAdapterOptions {
    /** The live subscription adapters, by provider route. */
    adapters: Partial<Record<ProviderId, AccountAwareAdapter>>;
    health: PoolHealthRegistry;
    usage: PoolUsageTracker;
    strategy: PoolStrategy;
    /** A challenger must out-urgency the sticky member by this factor to take over. */
    switchMargin: number;
    /** The default account of one provider (for config members omitting `account`). */
    defaultAccount: (provider: ProviderId) => Promise<string | undefined>;
    /** Resolve legacy account aliases before pool deduplication and cache identity. */
    resolveAccount?: (provider: ProviderId, account: string) => Promise<string>;
    /** User-configured picker entries (ordered fallbacks), by tier id. */
    tiers: Record<string, PoolMemberRef[]>;
    onWarn: (message: string) => void;
}
export declare class PoolAdapter extends LlmAdapter {
    private readonly options;
    /** sessionId|poolId → member key of the last member that served a chunk. */
    private readonly sticky;
    /** Messages already warned about — a member can fail resolution repeatedly. */
    private readonly warned;
    private readonly tiers;
    constructor(options: PoolAdapterOptions);
    private warnOnce;
    private tierFor;
    /** Configured tier picker rows for one provider. */
    modelsForProvider(provider: ProviderId): Promise<LlmModelInfo[]>;
    /** Whether `model` on `provider`'s route is a configured tier. */
    owns(provider: ProviderId, model: string): Promise<boolean>;
    /**
     * Resolve every member's account (config members may omit it to mean "the
     * default account") and drop members with no resolvable login. Duplicates
     * collapse — an explicitly pinned account and the default may coincide.
     */
    private concrete;
    /**
     * Resolve a pool model to the conservative INTERSECTION of its members'
     * capabilities: the smallest context window and output cap, the reasoning
     * efforts every member supports, and the modalities all of them accept —
     * so a request valid for the pool stays valid after a failover. Capability
     * metadata is account-specific, so every distinct member is resolved.
     */
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    private streamMembers;
    /**
     * Health and known quota exhaustion filter BOTH strategies. An applicable
     * window at >=100% is skipped unless Codex reports remaining credits; those
     * accounts stay eligible but rank after every account that still has
     * included quota. `quota_aware` ranks healthy members by urgency, then
     * tries near-full (95–<100%) members by urgency too. Members without
     * telemetry score zero. Stickiness cannot retain an exhausted member, or
     * a credit-funded member while included quota remains; within the preferred
     * class it uses `switchMargin`.
     */
    private select;
    /** Pin the serving member to the session (with bounded memory). */
    private remember;
    /**
     * The error for an exhausted pool. It says WHY (issue #139): the last
     * member failure of this request when members were tried, or the cooling
     * record that kept every member out of the candidate set — and its `code`
     * is that failure's own code, never a synthetic `RATE_LIMIT` (a transport
     * blip on a single-member pool used to be reported as a rate limit). The
     * earliest recovery hint is scoped to THIS pool's members (the health
     * registry is shared across pools). `retryNow` drops the hint: a member
     * that returned an empty completion keeps no cooldown and can be retried
     * at once, so another member's cooldown must not set the wait.
     */
    private exhausted;
}
