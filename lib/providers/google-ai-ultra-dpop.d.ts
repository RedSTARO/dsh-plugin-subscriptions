import { webcrypto } from 'node:crypto';
export declare const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export interface EcPrivateJwk {
    kty: 'EC';
    crv: 'P-256';
    x: string;
    y: string;
    d: string;
}
export declare function isEcPrivateJwk(value: unknown): value is EcPrivateJwk;
export declare function generateDpopKey(): Promise<EcPrivateJwk>;
export declare function importDpopKey(key: EcPrivateJwk): Promise<webcrypto.CryptoKey>;
export declare function signDpopProof(key: EcPrivateJwk, signingKey: webcrypto.CryptoKey, options?: {
    code?: string;
    nonce?: string;
    iat?: number;
}): Promise<string>;
