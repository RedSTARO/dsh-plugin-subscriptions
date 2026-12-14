import test from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../lib/index.js';

test('quota strategy defaults to wait for new and existing profiles', () => {
  assert.equal(Config({}).rateLimit.strategy, 'wait');
  const legacy = { wait: true, maxWaitMs: 608400000 };
  assert.deepEqual(Config({ rateLimit: { ...legacy } }).rateLimit, { ...legacy, strategy: 'wait' });
});

test('quota strategy is a localized four-choice enum and survives config reload', () => {
  const field = Config.dict.rateLimit.dict.strategy;
  assert.equal(field.list.length, 4);
  for (const option of field.list) {
    assert.ok(option.meta.description.zh && option.meta.description.en);
  }
  for (const strategy of ['auto', 'same-plan', 'manual', 'wait']) {
    const rateLimit = { strategy, wait: false, maxWaitMs: 123456 };
    const config = Config({ rateLimit: { ...rateLimit } });
    assert.deepEqual(Config(JSON.parse(JSON.stringify(config))).rateLimit, rateLimit);
  }
  assert.throws(() => Config({ rateLimit: { strategy: 'unsupported' } }));
});
