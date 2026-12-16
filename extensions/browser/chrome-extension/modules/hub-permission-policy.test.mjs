import test from 'node:test';
import assert from 'node:assert/strict';
import {createHubPermissionPolicy} from './hub-permission-policy.js';
function native(){const calls=[];return{calls,contentSettings:Object.fromEntries(['location','notifications','camera','microphone','clipboard'].map(key=>[key,{set:async details=>calls.push({key,details}),get:async()=>({setting:'allow'}),clear:async details=>calls.push({key,clear:details})}]))};}
const grant={origin:'https://hub.example',permission:{name:'geolocation'},setting:'granted'};
test('exact native website permissions apply to Hub and relay as to every other website',async()=>{
 const api=native(),p=createHubPermissionPolicy(api);
 for(const origin of ['https://hub.example','https://relay.example:8443'])await p.prepare('Browser.setPermission',{...grant,origin}).execute(()=>{});
 assert.deepEqual(api.calls.map(call=>call.details.primaryPattern),['https://hub.example:443/*','https://relay.example:8443/*']);
});
test('unsupported Chrome permission semantics remain explicit native capability errors',()=>{
 const p=createHubPermissionPolicy(native());
 assert.throws(()=>p.prepare('Browser.grantPermissions',{origin:grant.origin,permissions:['geolocation']}),/deny-all-other-permissions/);
 assert.throws(()=>p.prepare('Browser.setPermission',{...grant,permission:{name:'unsupported'}}),/exact permission/);
});
test('native permission effects retain live authority checks and extension-owned cleanup',async()=>{
 const api=native(),p=createHubPermissionPolicy(api);let checks=0;
 await assert.rejects(p.prepare('Browser.setPermission',grant).execute(()=>{if(++checks===2)throw new Error('revoked');}),/revoked/);
 assert.equal(api.calls.length,1);await p.clearOwnedPermissions();assert.equal(api.calls.filter(call=>call.clear).length,5);
 const unavailable=createHubPermissionPolicy({});await unavailable.clearOwnedPermissions();assert.throws(()=>unavailable.prepare('Browser.setPermission',grant),/native contentSettings API/);
});
