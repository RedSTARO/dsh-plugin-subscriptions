import assert from 'node:assert/strict';
import test from 'node:test';
import { API_ROUTES, accountCandidates, apiModelId, apiModelName, listApiModels, parseApiModelId } from '../lib/api-key-models.js';
import { OFFICIAL_API_URLS } from '../lib/api-key-store.js';

const MODEL = 'gpt-6.2-sol';
const OTHER = 'gpt-6.1-sol';
const snapshot = [{ id: MODEL, name: 'GPT-6.2 Sol' }, { id: OTHER, name: 'GPT-6.1 Sol' }];
function account(id, overrides = {}) {
    return { id, label: id, provider: 'openai', models: [], baseURL: OFFICIAL_API_URLS.openai, wire: 'responses',
        speedTiers: { fast: 'fast', ultrafast: 'ultrafast' }, ...overrides };
}
function state(...accounts) { return { accounts, defaults: { openai: accounts[0]?.id } }; }
function visible(state, account) {
    return listApiModels(state, 'openai').filter(row => parseApiModelId(row.id).account === account);
}

test('account-route label precedes the picker delimiter and the model keeps its speed suffix', () => {
    const first = account('first', { label: 'Work · Main ·', catalog: snapshot, visibleModels: [MODEL] });
    const second = account('second', { label: 'Backup', catalog: snapshot, visibleModels: [MODEL] });
    const value = state(first, second);
    const all = listApiModels(value, 'openai');
    assert.equal(all.length, 6, 'two accounts × three speeds, no extra provider-level duplicates');
    assert.equal(visible(value, undefined).length, 0);
    for (const item of [first, second]) {
        const rows = visible(value, item.id);
        assert.equal(rows.length, 3);
        for (const [i, speed] of ['standard', 'fast', 'ultrafast'].entries()) {
            const row = rows[i];
            const decoded = parseApiModelId(row.id);
            const [label, title] = row.name.split(' · ');
            const suffix = speed === 'standard' ? '' : speed === 'fast' ? ' (Fast)' : ' (Ultrafast)';
            assert.equal(label.replaceAll('\u00a0', ' '), item.label);
            assert.equal(title, `GPT-6.2 Sol${suffix}`);
            assert.equal(row.provider, API_ROUTES.openai);
            assert.equal(row.id, apiModelId(MODEL, speed, item.id));
            assert.equal(apiModelName(value, 'openai', decoded, item), row.name);
        }
    }
});

test('display uses an explicit whitelist (even empty), then manual IDs, then discovery and built-ins', () => {
    const make = overrides => new Set(visible(state(account('a', overrides)), 'a').map(({ id }) => parseApiModelId(id).model));
    assert.deepEqual(make({ catalog: snapshot }), new Set([MODEL, OTHER]));
    assert.deepEqual(make({ catalog: snapshot, models: ['manually-added'] }), new Set(['manually-added']));
    assert.deepEqual(make({ catalog: snapshot, models: ['manually-added'], visibleModels: ['third-model'] }), new Set(['third-model']));
    assert.equal(make({ catalog: snapshot, visibleModels: [] }).size, 0);
    assert.deepEqual(make({ catalog: [] }), make({}));
    assert.ok(make({}).has(MODEL));
});

test('whitelist hides account rows without changing legacy and pinned call resolution', () => {
    const primary = account('primary', { catalog: snapshot, visibleModels: [], knownModels: ['old-model'] });
    const backup = account('backup', { catalog: snapshot, visibleModels: [MODEL] });
    const value = state(primary, backup);
    assert.deepEqual(visible(value, 'primary'), []);
    assert.deepEqual(visible(value, undefined), []);
    assert.deepEqual(visible(value, 'backup').map(row => parseApiModelId(row.id).model), [MODEL, MODEL, MODEL]);
    assert.deepEqual(accountCandidates(value, 'openai', parseApiModelId(MODEL)).map(({ id }) => id), ['primary', 'backup']);
    for (const [model, source] of [['old-model', 'primary'], [MODEL, 'backup']]) {
        assert.deepEqual(accountCandidates(value, 'openai', parseApiModelId(apiModelId(model, 'standard', source))).map(({ id }) => id), [source]);
    }
    assert.deepEqual(accountCandidates(value, 'openai', parseApiModelId('invented-model')), []);
});

test('duplicate vendor display names fall back to distinguishable IDs, without changing aliases', () => {
    const source = account('a', { catalog: [{ id: MODEL, name: 'Sol' }, { id: OTHER, name: 'Sol' }] });
    const rows = visible(state(source), 'a').filter(row => parseApiModelId(row.id).speed === 'standard');
    assert.deepEqual(rows.map(row => row.name), [`a · ${MODEL}`, `a · ${OTHER}`]);
});
