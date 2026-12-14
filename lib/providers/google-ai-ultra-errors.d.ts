export declare const GOOGLE_ALLOWANCE_LIMIT_CODE = "GOOGLE_AI_ULTRA_ALLOWANCE_LIMIT";
export declare function googleRecord(value: unknown): Record<string, unknown>;
type ErrorKind = 'model_unavailable' | 'allowance_limit' | 'rate_limited' | 'scope_missing' | 'client_or_api_disabled' | 'not_entitled' | 'region_unsupported' | 'stateless_required' | 'invalid_argument' | 'unauthorized' | 'not_found' | 'transient' | 'other';
export interface GoogleErrorDecision {
    kind: ErrorKind;
    status: number;
    code: string;
    message: string;
    retryable: boolean;
    waitSeconds?: number | undefined;
}
export declare function allowanceDecision(waitSeconds?: number): GoogleErrorDecision;
export declare function classifyGoogleAiUltraError(httpStatus: number | undefined, value: unknown, headers?: Headers, now?: number): GoogleErrorDecision;
export declare function googleAiUltraLlmError(decision: GoogleErrorDecision): import("@deepseek-ai/dsh-llm").LlmError;
export declare class GoogleAllowanceCooldowns {
    private readonly until;
    record(account: string, decision: GoogleErrorDecision, now?: number): void;
    active(account: string, now?: number): GoogleErrorDecision | undefined;
    clear(account: string): void;
}
export {};
