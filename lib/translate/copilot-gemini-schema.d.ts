/**
 * Copilot Gemini `/chat/completions` tool-schema sanitizer.
 *
 * GitHub Copilot proxies Gemini models through a Vertex/Gemini Schema
 * translation layer that rejects standard JSON Schema constructs other
 * Copilot backends (Claude, GPT) accept, returning a generic HTTP 400
 * `invalid_request_body`. This module normalizes tool definitions at the
 * Copilot Gemini chat boundary without mutating caller schemas or touching
 * non-Gemini models.
 */
/**
 * Whether a Copilot model identifier targets a Gemini model (bare `gemini-*`
 * or vendor-prefixed `google/gemini-*`, case-insensitive).
 * @param model - wire model identifier.
 * @returns true when the model is a Gemini model.
 */
export declare function isCopilotGeminiModel(model: string): boolean;
/**
 * Sanitize one tool's JSON Schema `parameters` object for GitHub Copilot's
 * Gemini `/chat/completions` endpoint without mutating the input.
 * @param parameters - tool parameter schema.
 * @returns a Gemini-compatible object-rooted JSON Schema.
 */
export declare function sanitizeCopilotGeminiSchema(parameters: Record<string, unknown>): Record<string, unknown>;
/**
 * Sanitize a Chat Completions `tools` array for GitHub Copilot's Gemini models:
 * deduplicates tools by function name (keeping the first declaration), ensures
 * a non-empty description, and normalizes every `function.parameters` schema.
 * Input objects are never mutated.
 * @param tools - wire Chat Completions tools produced by `toChatTools`.
 * @returns sanitized tools array ready for Copilot Gemini `/chat/completions`.
 */
export declare function sanitizeCopilotGeminiChatTools(tools: readonly Record<string, unknown>[]): Record<string, unknown>[];
