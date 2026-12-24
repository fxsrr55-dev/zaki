import {stripTypeScriptTypes} from 'node:module'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import * as policy from '../src/recovery.ts'
const src=stripTypeScriptTypes(readFileSync('src/index.ts','utf8')).replace(/^import .*$/gm,'').replace("export default Plugin.define","return Plugin.define").replaceAll("export function","function")
const noop=()=>{}, hooks={},calls=[],q=[]
const sidecar={start:noop,stop:noop,options:async()=>({auto:true})}
const mocks={Plugin:{define:x=>x},Sidecar:class{constructor(){return sidecar}},setupEgressIdentity:noop,setupDeepAI:()=>noop,setupOmniRoute:()=>noop,setupPromptCacheKey:noop,InfiniteRpc:{},...policy,homedir:()=>'/mock',join:()=>'',readFile:async()=>'{"url":"http://localhost"}',fetch:async()=>({ok:true,json:async()=>({data:{busy:true}})})}
const plugin=Function(...Object.keys(mocks),src)(...Object.values(mocks))
const sleep=n=>new Promise(r=>setTimeout(r,n))
const dispose=await plugin.setup({rpc:{register:async()=>({dispose:async()=>{}})},command:{transform:noop},session:{hook:(n,f)=>hooks[n]=f,synthetic:async x=>calls.push(x.sessionID)},event:{async *subscribe({signal}){while(!signal.aborted){if(q.length)yield q.shift();else await sleep(2)}}}})
const error={type:'provider.free-limit',retryAfterMs:1000}
const emit=(id,t,err=error)=>q.push({type:'session.execution.'+t,data:{sessionID:id,error:err}})
for (const id of ['hook','cancel','resume','busy','manual'])emit(id,'started')
await sleep(20)
const e={sessionID:'hook',error,model:{providerID:'fixture'}}
await hooks.retry(e)
assert.deepEqual(e.decision,{retry:true,delay:1000})
await hooks.retry(e)
assert.deepEqual(e.decision,{retry:false})
for(const id of ['hook','cancel','resume','busy','resume'])emit(id,'failed')
emit('manual','failed',{type:'provider.free-limit'})
emit('cancel','interrupted')
await sleep(1250)
dispose()
assert.deepEqual(calls,['resume'])
console.log('PASS simulated hook, duplicate failure, cancel, busy, manual, idle resume')
