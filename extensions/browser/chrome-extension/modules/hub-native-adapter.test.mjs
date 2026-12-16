import test from 'node:test';
import assert from 'node:assert/strict';
import {createHubNativeAdapter} from './hub-native-adapter.js';
import {createRelayCommandHandler} from './relay-command-handler.js';
import {createHubSession} from './hub-session.js';
import {isHubNativeCommand} from './hub-method-policy.js';
import {hubCommandId} from './hub-command-id.js';

test('actual Hub session and original dispatcher forward native Ahost/Hub commands without address or embedded-frame inspection',async()=>{
 const previous=globalThis.chrome,calls=[],sent=[];
 const browserId='00000000-0000-4000-8000-000000000001',sessionId='00000000-0000-4000-8000-000000000002';
 const actor={machineId:'a'.repeat(64),agent:'test'};
 const nativeTree={frameTree:{frame:{id:'root',loaderId:'root',url:'https://clients.ahost.uz/clientarea.php?action=domains'},childFrames:[{frame:{id:'failed',loaderId:'child',url:'chrome-error://chromewebdata/'}},{frame:{id:'hub',loaderId:'hub',url:'https://hub.example/api/browser/manage'}}]}};
 const chromeApi={debugger:{sendCommand:async(target,method,params)=>{calls.push({target,method,params});return method==='Page.getFrameTree'?structuredClone(nativeTree):{native:true};}}};
 globalThis.chrome=chromeApi;
 try{
  const adapter=createHubNativeAdapter({chromeApi});
  const manager=createHubSession({browserId,now:()=>1000,send:frame=>sent.push(frame),validateCommand:frame=>isHubNativeCommand(frame,{assignedSeq:true}),inventory:async()=>({type:'hello',tabs:[]}),createNativeSession:hooks=>({
   dispatch:createRelayCommandHandler({...hooks,captureAccess:()=>({}),captureDebugger:()=>()=>{},requireAccessibleTab:async()=>({id:7}),beforeNativeCommand:(target,method,params,current)=>adapter.prepare(target,method,params,current)}),retire:async()=>{},
  })});
  const base={v:1,browserId,sessionId,epoch:1,grantVersion:1,actor};
  const command=(seq,method,params={})=>({...base,type:'command',commandId:hubCommandId(sessionId,seq),deadline:2000,admissionDeadline:2000,method:'relay.command',params:{type:'cdp',seq,tabId:7,method,params}});
  await assert.rejects(manager.receive(command(1,'Runtime.evaluate',{expression:'document.title'})),/Stale/);assert.equal(calls.length,0);
  await manager.receive({...base,type:'session.start'});
  await manager.receive(command(1,'Runtime.evaluate',{expression:'document.title'}));
  await manager.receive(command(2,'Page.navigate',{url:'https://hub.example/api/browser/manage'}));
  await manager.receive(command(3,'Input.insertText',{text:'synthetic'}));
  await manager.receive(command(4,'Page.getFrameTree'));
  assert.deepEqual(calls.map(call=>call.method),['Runtime.evaluate','Page.navigate','Input.insertText','Page.getFrameTree']);
  assert.deepEqual(calls[0].params,{expression:'document.title'});
  assert.deepEqual(sent.filter(frame=>frame.type==='result').at(-1).result,nativeTree);
  const event={type:'cdpEvent',tabId:7,method:'Network.requestWillBeSent',params:{requestId:'native',request:{url:'https://hub.example/api/browser/manage'}}};
  manager.event(event);assert.deepEqual(sent.at(-1).frame,event);
  await manager.stop();const before=calls.length;
  await assert.rejects(manager.receive(command(5,'Runtime.evaluate',{expression:'document.title'})),/Stale/);assert.equal(calls.length,before);
 }finally{globalThis.chrome=previous;}
});

test('upgrade cleanup removes only retired extension-owned blocking rules and adds none',async()=>{
 const updates=[];const rules=[{id:42},{id:1700000},{id:1799999},{id:1800000}];
 const adapter=createHubNativeAdapter({chromeApi:{declarativeNetRequest:{getSessionRules:async()=>rules,updateSessionRules:async value=>updates.push(value)}}});
 await adapter.cleanup();assert.deepEqual(updates,[{removeRuleIds:[1700000,1799999]}]);
});

test('native cookie translation uses the actual dispatcher without a page-tree read',async()=>{
 const previous=globalThis.chrome,calls=[],sent=[];
 globalThis.chrome={debugger:{sendCommand:async(target,method,params)=>{calls.push(method);return method==='Network.getAllCookies'?{cookies:[{name:'synthetic',value:'fixture',domain:'hub.example',path:'/'}]}:{};}}};
 try{
  const adapter=createHubNativeAdapter();const dispatch=createRelayCommandHandler({isCurrent:()=>true,send:frame=>sent.push(frame),captureAccess:()=>({}),captureDebugger:()=>()=>{},requireAccessibleTab:async()=>({id:7}),beforeNativeCommand:(target,method,params,current)=>adapter.prepare(target,method,params,current)});
  await dispatch({type:'cdp',seq:1,tabId:7,method:'Storage.getCookies',params:{}});
  assert.deepEqual(calls,['Network.getAllCookies']);assert.equal(sent[0].result.cookies[0].domain,'hub.example');
 }finally{globalThis.chrome=previous;}
});
