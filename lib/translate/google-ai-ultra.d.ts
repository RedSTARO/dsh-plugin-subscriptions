import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { TranslatableMessage } from './resolved.js';
type Text = {
    type: 'text';
    text: string;
};
type Image = {
    type: 'image';
    mime_type: string;
    data: string;
};
type Step = {
    type: 'user_input';
    content: (Text | Image)[];
} | {
    type: 'model_output';
    content: Text[];
} | {
    type: 'thought';
    signature?: string;
    summary?: Text[];
} | {
    type: 'function_call';
    id: string;
    name: string;
    arguments: Record<string, unknown>;
} | {
    type: 'function_result';
    call_id: string;
    name?: string;
    result: string | Record<string, unknown> | (Text | Image)[];
    is_error?: true;
};
/** Preserve JSON Schema keywords and inline local definitions when possible. */
export declare function googleToolParameters(parameters: Record<string, unknown>): Record<string, unknown>;
export declare function googleInteractionsRequest(options: GenerateOptions & {
    toolChoice?: 'auto' | 'none' | 'any' | {
        type: 'function';
        name: string;
    };
}, messages: readonly TranslatableMessage[], maxTokens?: number): {
    generation_config: {
        stop_sequences?: string[];
        tool_choice?: "auto" | "none" | "any" | {
            allowed_tools: {
                mode: string;
                tools: string[];
            };
        };
        thinking_level?: never;
        thinking_summaries?: never;
        max_output_tokens: number;
    } | {
        stop_sequences?: string[];
        tool_choice?: "auto" | "none" | "any" | {
            allowed_tools: {
                mode: string;
                tools: string[];
            };
        };
        thinking_level: string;
        thinking_summaries?: never;
        max_output_tokens: number;
    } | {
        stop_sequences?: string[];
        tool_choice?: "auto" | "none" | "any" | {
            allowed_tools: {
                mode: string;
                tools: string[];
            };
        };
        thinking_level: string;
        thinking_summaries: string;
        max_output_tokens: number;
    };
    tools?: {
        type: string;
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    }[];
    system_instruction?: string;
    model: string;
    store: boolean;
    stream: boolean;
    input: Step[];
};
export declare function googleInteractionsUsage(wire: Record<string, unknown>): TokenUsage;
export declare class GoogleInteractionsStream {
    private readonly onError;
    private readonly open;
    private readonly replay;
    private interactionId;
    private status;
    private sawToolCall;
    completed: boolean;
    constructor(onError: (body: unknown) => never);
    push(value: unknown, eventName?: string): StreamChunk[];
    private start;
    private delta;
    private stop;
}
export {};
