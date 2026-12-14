import { test } from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('bundled settings renders API actions and panels alongside OAuth',()=>{
 const js=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
 let factory;
 const jsx=(type,props)=>({type,props});
 const react={createElement:(type,props,...children)=>jsx(type,{...props,children}), useEffect(){},useLayoutEffect(){},useState:v=>[typeof v==='function'?v():v,()=>{}],useMemo:f=>f(),useCallback:f=>f,useRef:current=>({current}),useId:()=> 'test',useSyncExternalStore:(_,get)=>get(),memo:f=>f,forwardRef:f=>f};
 vm.runInNewContext(js.replace('exports.apply = apply;', 'exports.settings = registerApiKeyClient({effect(){},locale:{bind:()=>k=>k}}, {}, SubscriptionsSection);'),{DOMException,localStorage:{getItem:()=>null},window:{localStorage:{getItem:()=>null},__ModuleLoader__:{load:m=>factory=m.factory}},Intl,URL,TextEncoder,TextDecoder});
 const {settings}=factory(id=>id==='react'?react:id==='react/jsx-runtime'?{jsx,jsxs:jsx}:{});
 const entry=settings({rpc:{},t:k=>k}).props.children.at(-1);
 const tree=entry.type(entry.props);
 function* walk(x){if(Array.isArray(x)){for(const y of x)yield* walk(y)}else if(x?.props){yield x;yield* walk(x.props.children)}}
 const panels=[...walk(tree)].filter(n=>n.props['data-subscription-provider']);
 for (const id of ['antigravity','google-ai-ultra']) {
   assert.equal(panels.filter(n=>n.props['data-subscription-provider']===id).length,1,id);
 }
 for(const id of ['codex','claude','deepseek']){
 const panel=panels.find(n=>n.props['data-subscription-provider']===id);
 assert.ok(panel,id);assert.ok([...walk(panel)].some(n=>n.props.className==='dsh-api-keys ak-header'),id);
 }
 assert.ok([...walk(tree)].some(n=>n.type?.name==='ProviderApiContent'));
 assert.match(js,/props.SubscriptionSettings \?\? SubscriptionsSection/);
});

test('composer isolates Codex from Gemini even after switching models',()=>{
 const js=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
 const api=vm.runInNewContext(js.slice(js.indexOf('function retainSubscriptionSelection('),js.indexOf('\n}',js.indexOf('function expandedDisplays('))+2)+'\n({retainSubscriptionSelection,collapsedDisplays,expandedDisplays})',{PROVIDER_NAMES:{codex:'Codex',antigravity:'Gemini'}});
 const gemini={provider:'antigravity'}, codex={provider:'codex'};
 assert.equal(api.retainSubscriptionSelection(gemini,undefined),undefined);
 assert.equal(api.retainSubscriptionSelection(gemini,{...gemini,model:'gpt-oss-120b'}),undefined);
 assert.equal(api.retainSubscriptionSelection(gemini,codex),codex);
 for(const select of [api.collapsedDisplays,api.expandedDisplays]){
   assert.deepEqual([...select([gemini,codex],'codex')],[codex]);
   assert.equal(select([gemini],'codex').length,0);
   assert.equal(select([gemini],undefined).length,0);
 }
});
