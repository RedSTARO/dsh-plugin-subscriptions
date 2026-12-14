import type { FlowSpec, OAuthAttempt } from '../auth/oauth-flow.js';
import type { GoogleAiUltraSession } from '../auth/store.js';
import type { FetchFn } from './common.js';
export declare const GOOGLE_AI_ULTRA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export declare const GOOGLE_AI_ULTRA_PREEMPT_MS: number;
export declare const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_ID = "1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om.apps.googleusercontent.com";
export declare const GOOGLE_AI_ULTRA_DEFAULT_CLIENT_SECRET = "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";
export declare const GOOGLE_SIGN_IN_AGAIN = "Your Google AI Ultra sign-in expired or was revoked. Sign in again in Settings \u2192 Subscriptions. Google AI Ultra grants have a 7-day sign-in window.";
export interface GoogleAiUltraConfig {
    clientId?: string;
    clientSecret?: string;
    baseURL?: string;
}
interface SettingsCredentials {
    oauthClientId?: string;
    oauthClientSecret?: string;
}
export interface GoogleAiUltraCredentials {
    clientId: string;
    clientSecret: string;
    source: 'settings' | 'config' | 'env' | 'default';
}
export declare function resolveGoogleAiUltraCredentials(settings?: SettingsCredentials, config?: GoogleAiUltraConfig, env?: NodeJS.ProcessEnv): GoogleAiUltraCredentials;
export declare function redactGoogleAiUltraOAuthError(message: string, ...overrideSecrets: (string | undefined)[]): string;
export declare function googleAiUltraFlow(credentials: GoogleAiUltraCredentials): FlowSpec;
export declare function googleIdentity(token: unknown, nonce: string, clientId: string, now?: number): {
    name?: string;
    account?: string;
    sub: string;
};
export declare function isGoogleAiUltraPermanentRefreshError(error: unknown): boolean;
export declare function exchangeGoogleAiUltraCode(code: string, attempt: Pick<OAuthAttempt, 'pkce' | 'redirectUri' | 'nonce'>, credentials: GoogleAiUltraCredentials, fetchFn?: FetchFn): Promise<GoogleAiUltraSession>;
export declare function refreshGoogleAiUltra(session: GoogleAiUltraSession, credentials: GoogleAiUltraCredentials | (() => GoogleAiUltraCredentials), fetchFn?: FetchFn): Promise<GoogleAiUltraSession>;
export declare function revokeGoogleAiUltraToken(refreshToken: string, fetchFn?: FetchFn): Promise<void>;
export {};
