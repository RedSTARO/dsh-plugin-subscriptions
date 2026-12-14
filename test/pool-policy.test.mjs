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
  for(const policy of ['auto','same-plan']) test(`${mode}: ${policy} limits candidates`,async()=>{
    const {calls,run}=setup(policy,mode);await run();assert.deepEqual(calls,[...(mode==='runtime'?['a']:[]),policy==='auto'?'b':'c']);
  });
  for(const policy of ['wait','manual'])test(`${mode}: ${policy} never spends Pro`,async()=>{
    const {calls,run}=setup(policy,mode);for(let i=0;i<2;i++)await assert.rejects(run(),error=>{
      assert.equal(error.code,policy==='wait'?'RATE_LIMIT':QUOTA_EXCEEDED_CODE);
      if(policy==='wait')assert.ok(error.failure.providerRetryAfterMs>55000);return true;
    });assert.deepEqual(calls,mode==='runtime'?['a']:[]);
  });
}
test('unknown plans never match',async()=>{const {calls,run}=setup('same-plan','runtime',[]);await assert.rejects(run(),{code:'RATE_LIMIT'});assert.deepEqual(calls,['a']);});
