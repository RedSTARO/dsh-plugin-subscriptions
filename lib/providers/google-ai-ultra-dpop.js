import { randomBytes, createHash, webcrypto } from 'node:crypto';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export function isEcPrivateJwk(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const key = value;
    return key.kty === 'EC' && key.crv === 'P-256'
        && [key.x, key.y, key.d].every(field => typeof field === 'string' && field.length > 0);
}
const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
export async function generateDpopKey() {
    const { privateKey } = await webcrypto.subtle.generateKey(algorithm, true, ['sign']);
    const { kty, crv, x, y, d } = await webcrypto.subtle.exportKey('jwk', privateKey);
    const key = { kty, crv, x, y, d };
    if (!isEcPrivateJwk(key))
        throw new Error('Could not generate Google OAuth proof key');
    return key;
}
export function importDpopKey(key) {
    if (!isEcPrivateJwk(key))
        throw new Error('Invalid Google OAuth proof key');
    const { kty, crv, x, y, d } = key;
    return webcrypto.subtle.importKey('jwk', { kty, crv, x, y, d }, algorithm, false, ['sign']);
}
export async function signDpopProof(key, signingKey, options = {}) {
    const { kty, crv, x, y } = key;
    const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, crv, x, y } };
    const jti = options.code === undefined
        ? randomBytes(24).toString('base64url')
        : createHash('sha256').update(options.code).digest('base64url');
    const payload = {
        jti, htm: 'POST', htu: GOOGLE_TOKEN_URL,
        iat: options.iat ?? Math.floor(Date.now() / 1000),
        ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
    };
    const input = [header, payload].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    const signature = Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, Buffer.from(input)));
    if (signature.length !== 64)
        throw new Error('Unexpected Google OAuth proof signature format');
    return input + '.' + signature.toString('base64url');
}
