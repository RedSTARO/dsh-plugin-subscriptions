import type { ModelEntry } from './common.js';
export declare const SINGLE_REQUEST_OUTPUT_CAP = 65536;
export declare const GOOGLE_AI_ULTRA_CONTEXT_WINDOW = 1048576;
export declare const GOOGLE_AI_ULTRA_MODELS: ModelEntry[];
export declare function bareGoogleModel(id: string): string;
export declare function googleThinkingProfile(model: string): {
    levels: readonly string[];
    defaultLevel: string;
} | undefined;
export declare function googleThinkingConfig(model: string, effort?: string): {
    thinking_level?: never;
    thinking_summaries?: never;
} | {
    thinking_level: string;
    thinking_summaries?: never;
} | {
    thinking_level: string;
    thinking_summaries: string;
};
