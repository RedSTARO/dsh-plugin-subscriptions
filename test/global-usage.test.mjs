import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {aggregate,globalUsage} from '../lib/dsh-usage.js';
import {mkdtemp,appendFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const url=new URL('../lib/index.js',import.meta.url).href;
const hook=registerHooks({load(id,ctx,next){const v=next(id,ctx);if(id===url)v.source=String(v.source)+'\nexport {buildUsageDashboard,readUsageDashboard};';return v;}});
const {buildUsageDashboard,readUsageDashboard}=await import(url);hook.deregister();
const now=Date.now();const row=(key,provider,input,ts=now)=>JSON.stringify({key,provider,ts,input,model:'~account:secret:demo',output:2,cacheRead:3,cacheWrite:4,reasoning:1});
test('all DSH providers, corrected records, cached and reasoning tokens, filters',async()=>{
 const data=await aggregate([row('1','',99),row('1','deepseek-account',10),row('2','codex',20),row('3','xiaomi',30,now-100*86400000),'broken'],now);
 const view=(provider,range)=>{const q=readUsageDashboard({scope:'dsh',provider,range});assert.equal(q.global,true);return buildUsageDashboard({...data,now,global:true},q)};
 const a=view('all','all');assert.equal(a.summary.totalTokens,87);assert.equal(a.summary.reasoningTokens,3);assert.equal(a.providers.length,3);assert.ok(!JSON.stringify(a).includes('secret'));assert.equal(a.heatmap.length,182);assert.equal(view('all','30d').summary.totalTokens,48);assert.equal(view('deepseek-account','30d').summary.totalTokens,19);assert.throws(()=>readUsageDashboard({provider:'xiaomi'}));
});
test('refresh sees appended data',async()=>{const dir=await mkdtemp(join(tmpdir(),'usage-test-'));const f=join(dir,'usage.jsonl');try{await appendFile(f,row('1','codex',1)+'\n');assert.equal((await globalUsage(f)).providers.length,1);await appendFile(f,row('2','openai-api',2)+'\n');assert.equal((await globalUsage(f)).providers.length,2)}finally{await rm(dir,{recursive:true})}});
if(process.env.CHECK_DSH_USAGE)test('compare actual dashboard and independent ledger sums',async()=>{const f=join(process.env.DSH_HOME,'token-stats','usage.jsonl');const data=await globalUsage(f);const a=buildUsageDashboard({...data,now,global:true},{range:'all'});const rows=new Map();for(const line of (await (await import('node:fs/promises')).readFile(f,'utf8')).trim().split('\n')){const r=JSON.parse(line);rows.set(r.key,r.input+r.output+r.cacheRead+r.cacheWrite)}assert.equal(a.summary.totalTokens,[...rows.values()].reduce((x,y)=>x+y,0));console.log(rows.size,a.summary,a.providers.map(p=>[p.provider,p.totalTokens]));});
