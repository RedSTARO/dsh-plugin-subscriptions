import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeAccountChanges, mergeLatestAccounts } from '../src/client/account-preferences.js'
import { en, zh } from '../src/client/locales.js'
import { accountRouteLabels } from '../src/account-model-id.js'

test('model editor saves latest accounts, not its old draft, including removal', () => {
  const draft = { visibleModels: ['a'], accounts: { personal: { alias: 'Old' } } }
  assert.deepEqual(mergeLatestAccounts(draft, { accounts: { personal: { alias: 'New', poolEnabled: false } } }), {
    visibleModels: ['a'], accounts: { personal: { alias: 'New', poolEnabled: false } },
  })
  assert.deepEqual(mergeLatestAccounts(draft, {}), { visibleModels: ['a'] })
  assert.equal(draft.accounts.personal.alias, 'Old')
})
test('account manager preserves latest other settings and untouched accounts', () => {
  const latest = { visibleModels: [], tools: { image_generate: false }, contextWindows: { a: 1000 },
    accounts: { work: { alias: 'Work' }, personal: { alias: 'Old' } } }
  assert.deepEqual(mergeAccountChanges(latest, { personal: { alias: 'Personal' } }), {
    ...latest, accounts: { work: { alias: 'Work' }, personal: { alias: 'Personal' } },
  })
  assert.equal(latest.accounts.personal.alias, 'Old')
})
test('duplicate account labels stay distinct after the default account is reordered', () => {
  const accounts = [
    { key: 'b', label: 'Work · Team' },
    { key: 'a', label: 'Work · Team' },
    { key: 'c', label: 'Work · Team (1)' },
  ]
  const labels = accountRouteLabels(accounts)
  assert.deepEqual(accountRouteLabels([...accounts].reverse()), labels)
  assert.equal(new Set(labels.values()).size, accounts.length)
  assert.deepEqual([...labels.values()].map(label => label.replaceAll('\u00a0', ' ')), [
    'Work · Team (2)', 'Work · Team (3)', 'Work · Team (1)',
  ])
  assert.ok([...labels.values()].every(label => !label.includes(' · ')))
})

test('account manager has bilingual copy and explicitly limits isolation claims', () => {
  for (const key of Object.keys(en).filter(key => key.startsWith('accounts')) as (keyof typeof en)[]) {
    assert.ok(en[key].length)
    assert.ok(zh[key].length)
  }
  assert.match(en.accountsHint, /source in the model picker/)
  assert.match(en.accountsIndependentHint, /no cross-account fallback/)
  assert.match(zh.accountsIndependentHint, /不会跨账号回退/)
})
