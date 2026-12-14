import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { isApiModelId } from '../lib/api-key-catalog.js';

// The standalone client snippet is embedded in the existing ModuleLoader factory.
// Test only its pure candidate/ID helpers, with no Client or React runtime simulation.
const client = readFileSync(new URL('../lib/client/api-key-settings.js', import.meta.url), 'utf8');
const { apiKeyCatalogChoices: choices, apiKeyValidModelId: isClientModelId } = runInNewContext(
    `${client}\n({ apiKeyCatalogChoices, apiKeyValidModelId })`, {}, { timeout: 1000, filename: 'api-key-settings.js' },
);

function plain(value) { return JSON.parse(JSON.stringify(value)); }

test('model choice candidates prefer current metadata and keep manual or checked IDs after refresh', () => {
    const previous = {
        catalog: [{ id: 'old-catalog', name: 'Old name' }, { id: 'retained', name: 'Old label' }],
        models: ['old-manual'],
        modelCandidates: ['old-catalog', 'retained', 'old-manual', 'built-in', 'fixed'],
    };
    assert.deepEqual(plain(choices([
        { id: 'retained', name: 'Fresh display name' }, { id: 'new-model' }, { id: 'retained', name: 'Duplicate' },
    ], previous, ['custom', 'retained'], ['fixed', 'removed-but-checked'])), [
        { id: 'retained', name: 'Fresh display name' }, { id: 'new-model' }, { id: 'built-in' },
        { id: 'fixed' }, { id: 'custom' }, { id: 'removed-but-checked' },
    ]);
});

test('a new draft still supports manual and checked IDs without a catalog', () => {
    assert.deepEqual(plain(choices(undefined, null, ['valid-x', 'not valid', 'valid-x'], ['preserved-y', '~speed:fast:example'])), [
        { id: 'valid-x' }, { id: 'preserved-y' },
    ]);
});

test('client validation accepts the same supported model ID boundaries as the Host', () => {
    for (const id of [undefined, null, 1, '', 'model-1@v2', 'org/model', '中', 'id with spaces', '\n',
        '~account:invalid', '~speed:invalid', 'a'.repeat(200), 'a'.repeat(201)]) {
        assert.equal(isClientModelId(id), isApiModelId(id), String(id));
    }
});
