import test from 'node:test';
import assert from 'node:assert/strict';
import {createHubCookiePolicy} from './hub-cookie-policy.js';
const cookie={name:'synthetic',value:'fixture',domain:'hub.example',path:'/'};
test('cookie adapter returns all native domains, including Hub and relay, without website filtering',async()=>{
 const op=createHubCookiePolicy().prepare('Storage.getCookies',{});
 assert.equal(op.method,'Network.getAllCookies');
 const result={cookies:[cookie,{...cookie,domain:'.example'},{...cookie,domain:'relay.example',partitionKey:{topLevelSite:'https://hub.example',hasCrossSiteAncestor:true}}]};
 const before=structuredClone(result);await op.after(result,()=>assert.fail('read must not mutate'),()=>{});
 assert.deepEqual(result,before);
});
test('cookie writes keep original native values and allow Hub/relay URLs',()=>{
 const cookies=[cookie,{name:'native',value:'fixture',url:'https://relay.example/path'}];
 assert.deepEqual(createHubCookiePolicy().prepare('Storage.setCookies',{cookies}),{method:'Network.setCookies',params:{cookies}});
 assert.throws(()=>createHubCookiePolicy().prepare('Storage.getCookies',{browserContextId:'foreign'}),/default context/);
});
test('cookie clear includes every native domain and preserves partition identities',async()=>{
 const calls=[];const partition={...cookie,name:'partition',partitionKey:{topLevelSite:'https://hub.example',hasCrossSiteAncestor:true}};
 const result={cookies:[cookie,partition]};
 await createHubCookiePolicy().prepare('Storage.clearCookies',{}).after(result,async(method,params)=>calls.push({method,params}),()=>{});
 assert.deepEqual(result,{});assert.equal(calls.length,2);assert.equal(calls[0].params.domain,'hub.example');assert.deepEqual(calls[1].params.partitionKey,partition.partitionKey);
});
test('cookie clearing still stops on revoked native command authority',async()=>{
 let current=true,effects=0;
 await assert.rejects(createHubCookiePolicy().prepare('Storage.clearCookies',{}).after({cookies:[cookie,cookie]},async()=>{effects++;current=false;},()=>{if(!current)throw new Error('revoked');}),/stopped after 1 of 2.*revoked/);
 assert.equal(effects,1);
});
