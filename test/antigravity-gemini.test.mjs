import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AntigravityAdapter, fetchAntigravityModels, fetchAntigravityUsage } from '../lib/providers/antigravity.js';
import { groupAntigravityModels } from '../lib/providers/antigravity-models.js';

const ids = ['claude-sonnet-4-6', 'gpt-oss-120b', 'gemini-3-flash'];
const rows = ids.map(id => ({ id, name: id, antigravity: { visible: true } }));
const session = {projectId:'test', accessToken:'fake'};
const response = async () => Response.json({
    agentModelSorts: [{groups:[{modelIds:ids}]}],
    models: Object.fromEntries(ids.map(id => [id,{quotaInfo:{remainingFraction:0.5}}])),
});
test('Antigravity: restrict live selector, cached visibility and usage to Gemini', async () => {
    assert.deepEqual((await fetchAntigravityModels(session, {}, response)).map(m => m.id), ['gemini-3-flash']);
    assert.deepEqual(groupAntigravityModels(rows).map(m => m.id), ['gemini-3-flash']);
    assert.deepEqual((await fetchAntigravityUsage(session, {}, response)).windows.map(w => w.scope), ['gemini-3-flash']);
});
test('Antigravity: filter manual models and pool extras, reject stale selections before authentication', async () => {
    const adapter = new AntigravityAdapter({models:rows, discovery:false, tokens:{list:async()=>[{key:'test'}], peek:async()=>session},pool:()=>({modelsForProvider:async()=>rows})});
    assert.deepEqual((await adapter.listModels('antigravity')).map(m=>m.id), ['gemini-3-flash']);
    for (const model of ids.slice(0,2)) {
        const opts = {model, provider:'antigravity'};
        for (const request of [adapter.resolveModel(opts.provider, model), adapter.resolveOwnModel(opts.provider, model), adapter.stream(opts).next(), adapter.streamAccount(opts, 'test').next(), adapter.generate(opts), adapter.selectedOptions(opts)]) {
            await assert.rejects(request, {code:'NO_ADAPTER'});
        }
    }
    assert.equal((await adapter.selectedOptions({model:'gemini-3-flash'})).wireModel,'gemini-3-flash');
});
