import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
const url = new URL('../lib/index.js?pool-test', import.meta.url).href;
const hook = registerHooks({load(id, ctx, next){const result=next(id,ctx); if(id===url) result.source+='\nexport {PoolAdapter, PoolHealthRegistry, PoolUsageTracker, LlmError, QUOTA_EXCEEDED_CODE};'; return result;}});
const {PoolAdapter, PoolHealthRegistry, PoolUsageTracker, LlmError, QUOTA_EXCEEDED_CODE}=await import(url);
hook.deregister();
function setup(policy, mode='preflight', plans=['plus','pro','plus']) {
  const calls=[];
  const members=['a','b','c'].map(account=>({provider:'codex',account,model:'m'}));
  const usage=new PoolUsageTracker((p,a)=>async()=>({windows:[{kind:'weekly',usedPercent:a==='a' && mode==='preflight'?100:2,resetsAt:Date.now()+60000}]}));
  const adapter=new PoolAdapter({usage, health:new PoolHealthRegistry(), strategy:'priority',switchPolicy:()=>policy,
    adapters:{codex:{async *streamAccount(options,a){calls.push(a); if(a==='a')throw new LlmError('limit',QUOTA_EXCEEDED_CODE,{providerRetryAfterMs:60000}); yield {type:'text',text:'ok'};}}},
    defaultAccount:async()=> 'a',accountPlans:async()=>new Map(members.map((m,i)=>[m.account,plans[i]])), onWarn(){} });
  return {calls,run:(pool=members)=>adapter.streamMembers({model:'m',sessionId:'s',provider:'codex',messages:[]},pool).next()};
}
for(const mode of ['preflight','runtime']) {
  for(const policy of ['auto','same-plan']) test(`${mode}: ${policy} uses the other Plus before Pro`,async()=>{
    const {calls,run}=setup(policy,mode);await run();assert.deepEqual(calls,[...(mode==='runtime'?['a']:[]),'c']);
  });
  test(`${mode}: only auto crosses plans when no other Plus can serve`, async () => {
    const auto = setup('auto', mode, ['plus','pro','pro']);
    await auto.run();
    assert.deepEqual(auto.calls, mode === 'runtime' ? ['a','b'] : ['b']);
    const samePlan = setup('same-plan', mode, ['plus','pro','pro']);
    await assert.rejects(samePlan.run(), {code:'RATE_LIMIT'});
    assert.deepEqual(samePlan.calls, mode === 'runtime' ? ['a'] : []);
  });
  for(const policy of ['wait','manual'])test(`${mode}: ${policy} never spends Pro`,async()=>{
    const {calls,run}=setup(policy,mode);for(let i=0;i<2;i++)await assert.rejects(run(),error=>{
      assert.equal(error.code,policy==='wait'?'RATE_LIMIT':QUOTA_EXCEEDED_CODE);
      if(policy==='wait')assert.ok(error.failure.providerRetryAfterMs>55000);return true;
    });assert.deepEqual(calls,mode==='runtime'?['a']:[]);
  });
}
test('unknown plans never match',async()=>{const {calls,run}=setup('same-plan','runtime',[]);await assert.rejects(run(),{code:'RATE_LIMIT'});assert.deepEqual(calls,['a']);});

for (const order of [['plus', 'pro'], ['pro', 'plus']]) {
  test(`auto: a Pro transport failure never inherits the Plus cooldown (${order})`, async () => {
    const calls = [];
    const members = order.map(account => ({ provider: 'codex', account, model: 'm' }));
    const adapter = new PoolAdapter({
      health: new PoolHealthRegistry(), usage: new PoolUsageTracker(() => undefined),
      strategy: 'priority', switchPolicy: () => 'auto', onWarn() {},
      adapters: { codex: { async *streamAccount(_, account) {
        calls.push(account);
        if (account === 'plus') throw new LlmError('limit', 'RATE_LIMIT', {providerRetryAfterMs: 14976488});
        if (calls.filter(a => a === 'pro').length <= 2) throw new LlmError('network', 'TRANSPORT');
        yield { type: 'text', text: 'pro' };
      } } },
    });
    const run = () => adapter.streamMembers({provider:'codex', model:'m', sessionId:'s', messages:[]}, members).next();
    for (let i = 0; i < 2; i++) await assert.rejects(run(), error => {
      assert.equal(error.failure.providerRetryAfterMs, undefined);
      assert.equal(error.code, 'TRANSPORT');
      assert.doesNotMatch(error.message, /recovers in/);
      return true;
    });
    assert.equal((await run()).value.text, 'pro');
    assert.deepEqual(calls, [...order, 'pro', 'pro']);
  });
}

test('sticky pins only after success and changing default account unblocks wait/manual', async () => {
  let preferred = 'a';
  let aExhausted = true;
  const calls = [];
  const members = ['a', 'b'].map(account => ({ provider: 'codex', account, model: 'm' }));
  const usage = new PoolUsageTracker((p, a) => async () => ({
    windows: [{ kind: 'weekly', usedPercent: a === 'a' && aExhausted ? 100 : 2, resetsAt: Date.now() + 60000 }],
  }));
  const adapter = new PoolAdapter({
    usage,
    health: new PoolHealthRegistry(),
    strategy: 'priority',
    switchPolicy: () => 'wait',
    adapters: {
      codex: {
        async *streamAccount(options, account) {
          calls.push(account);
          if (account === 'a' && aExhausted) throw new LlmError('limit', QUOTA_EXCEEDED_CODE, { providerRetryAfterMs: 60000 });
          yield { type: 'text', text: `ok-${account}` };
        },
      },
    },
    defaultAccount: async () => preferred,
    accountPlans: async () => new Map([['a', 'plus'], ['b', 'pro']]),
    onWarn() {},
  });

  // 1) Initial failure does not lock sticky onto a; switching default to b immediately succeeds.
  await assert.rejects(adapter.streamMembers({ model: 'm', sessionId: 's1', provider: 'codex', messages: [] }, members).next(), { code: 'RATE_LIMIT' });
  preferred = 'b';
  const res1 = await adapter.streamMembers({ model: 'm', sessionId: 's1', provider: 'codex', messages: [] }, members).next();
  assert.equal(res1.value.text, 'ok-b');

  // 2) After a succeeds on s2 (sticky pinned to a), a later runs out of quota; switching default to b rescues s2 immediately.
  aExhausted = false;
  preferred = 'a';
  const res2 = await adapter.streamMembers({ model: 'm', sessionId: 's2', provider: 'codex', messages: [] }, members).next();
  assert.equal(res2.value.text, 'ok-a');
  aExhausted = true;
  await assert.rejects(adapter.streamMembers({ model: 'm', sessionId: 's2', provider: 'codex', messages: [] }, members).next(), { code: 'RATE_LIMIT' });
  preferred = 'b';
  const res3 = await adapter.streamMembers({ model: 'm', sessionId: 's2', provider: 'codex', messages: [] }, members).next();
  assert.equal(res3.value.text, 'ok-b');
  assert.deepEqual(calls, ['b', 'a', 'a', 'b']);
});

test('switchPolicy receives provider so different providers can use independent policies', async () => {
  const seenProviders = [];
  const calls = [];
  const membersFor = provider => ['a', 'b'].map(account => ({ provider, account, model: 'm' }));
  const usage = new PoolUsageTracker((p, a) => async () => ({
    windows: [{ kind: 'weekly', usedPercent: a === 'a' ? 100 : 2, resetsAt: Date.now() + 60000 }],
  }));
  const makeAdapter = provider => ({
    async *streamAccount(_options, account) {
      calls.push(`${provider}:${account}`);
      yield { type: 'text', text: `${provider}:${account}` };
    },
  });
  const adapter = new PoolAdapter({
    usage,
    health: new PoolHealthRegistry(),
    strategy: 'priority',
    switchPolicy: provider => {
      seenProviders.push(provider);
      return provider === 'codex' ? 'wait' : 'auto';
    },
    adapters: { codex: makeAdapter('codex'), grok: makeAdapter('grok') },
    defaultAccount: async () => 'a',
    accountPlans: async () => new Map([['a', 'plus'], ['b', 'pro']]),
    onWarn() {},
  });

  await assert.rejects(adapter.streamMembers({ model: 'm', sessionId: 's', provider: 'codex', messages: [] }, membersFor('codex')).next(), { code: 'RATE_LIMIT' });
  const grokRes = await adapter.streamMembers({ model: 'm', sessionId: 's', provider: 'grok', messages: [] }, membersFor('grok')).next();
  assert.equal(grokRes.value.text, 'grok:b');
  assert.deepEqual(seenProviders, ['codex', 'grok']);
  assert.deepEqual(calls, ['grok:b']);
});
