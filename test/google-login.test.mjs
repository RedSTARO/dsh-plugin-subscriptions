import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionsAuthController } from '../lib/index.js';

test('Gemini and Ultra start independent Google OAuth flows', async () => {
  const flows = {
    async start(provider, spec) {
      const authorizeUrl = spec.buildAuthorizeUrl({redirectUri: `http://localhost:51121${spec.callbackPath}`, pkce: {challenge:'test'}, state:provider, nonce:'test'});
      return {authorizeUrl, waitCode: () => new Promise(() => {})};
    }
  };
  const controller = new SubscriptionsAuthController(flows, {}, () => {}, () => undefined, {}, undefined, undefined, () => ({clientId:'test-ultra'}));
  const [regular, ultra] = await Promise.all(['antigravity','google-ai-ultra'].map(async id => {
    const url = new URL((await controller.login(id)).authorizeUrl);
    assert.equal(url.hostname,'accounts.google.com');
    assert.equal(url.searchParams.get('state'),id);
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    return url.searchParams;
  }));
  assert.equal(ultra.get('client_id'),'test-ultra');
  assert.ok(regular.get('client_id') && regular.get('client_id') !== ultra.get('client_id'));
  assert.notEqual(regular.get('scope'),ultra.get('scope'));
});
