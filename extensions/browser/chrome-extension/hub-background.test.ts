import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const saved=vi.hoisted(()=>({read:vi.fn(async():Promise<unknown>=>null),setStopped:vi.fn(async()=>{}),migrateHubOrigin:vi.fn(async(_change:unknown)=>{})}));
const pairing=vi.hoisted(()=>({readPackagedHubConfig:vi.fn(async():Promise<unknown>=>null),enrollHubBrowser:vi.fn(async()=>({})),pairHubBrowser:vi.fn()}));
const device=vi.hoisted(()=>({connectHubDevice:vi.fn(async():Promise<unknown>=>({state:'pending'}))}));
vi.mock('./modules/hub-installation-store.js',()=>({createHubInstallationStore:()=>saved}));
vi.mock('./modules/hub-pairing.js',()=>pairing);
vi.mock('./modules/hub-device-connection.js',()=>device);
const browserId='00000000-0000-4000-8000-000000000001';
const record={browserId,hubOrigin:'https://hub.example',privateKey:{},stopped:false};
beforeEach(()=>{
 saved.read.mockReset().mockImplementation(async()=>null);saved.setStopped.mockReset();saved.migrateHubOrigin.mockReset().mockImplementation(async()=>{});
 pairing.readPackagedHubConfig.mockReset().mockImplementation(async()=>null);pairing.enrollHubBrowser.mockReset().mockImplementation(async()=>({}));
 device.connectHubDevice.mockReset().mockImplementation(async()=>({state:'pending'}));
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();vi.resetModules();});
function chromeApi(calls:string[]=[],local=new Map<string,unknown>(),version='0.5.0',session=new Map<string,unknown>()){
 const onAlarm={addListener:vi.fn()};const event=()=>({addListener:vi.fn()});
 return {action:{onClicked:event(),setBadgeText:vi.fn(),setBadgeBackgroundColor:vi.fn(),setTitle:vi.fn()},
  runtime:{id:'ext',onMessage:event(),onInstalled:event(),onStartup:event(),getManifest:()=>({version}),getURL:(p:string)=>`chrome-extension://id/${p}`,reload:vi.fn()},
  storage:{session:{session,get:async(key:string|string[])=>Object.fromEntries([key].flat().filter((k)=>session.has(k)).map((k)=>[k,session.get(k)])),set:async(value:Record<string,unknown>)=>{for(const [k,v] of Object.entries(value))session.set(k,v);},remove:async(key:string|string[])=>{for(const k of [key].flat())session.delete(k);}},
   local:{local,get:async(key:string)=>local.has(key)?{[key]:local.get(key)}:{},set:async(value:Record<string,unknown>)=>{for(const [k,v] of Object.entries(value))local.set(k,v);},remove:async(key:string)=>{local.delete(key);}}},
  tabs:{query:async()=>[],onRemoved:event(),onReplaced:event(),onUpdated:event()},
  tabGroups:{onUpdated:event(),onRemoved:event()},
  debugger:{onEvent:event(),onDetach:event(),getTargets:vi.fn(async()=>[{id:'native-old',tabId:7,attached:true}]),detach:async()=>{calls.push('detached');}},
  declarativeNetRequest:{getSessionRules:async()=>[{id:42},{id:1700001}],updateSessionRules:async(value:unknown)=>{calls.push('rules-removed');expect(value).toEqual({removeRuleIds:[1700001]});}},
  alarms:{create:vi.fn(),onAlarm},
 };
}
it('actual background upgrade drains old debugger state and removes prior blocking rules once; reconnect alarms do not detach again',async()=>{
 const calls:string[]=[];
 const api=chromeApi(calls);
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(1));
 expect(calls).toEqual(['detached','rules-removed']);
 api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(2));
 expect(calls).toEqual(['detached','rules-removed']);
 expect(api.debugger.getTargets).toHaveBeenCalledTimes(1);
 expect(api.runtime.onInstalled.addListener).toHaveBeenCalledTimes(1);
 expect(api.runtime.onStartup.addListener).toHaveBeenCalledTimes(1);
});
it('an unpaired worker with a packaged key enrolls and connects with no settings step',async()=>{
 const config={hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Office'};
 pairing.readPackagedHubConfig.mockImplementation(async()=>config);
 saved.read.mockImplementationOnce(async()=>null).mockImplementation(async()=>record);
 device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
 vi.stubGlobal('chrome',chromeApi());
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(device.connectHubDevice).toHaveBeenCalledTimes(1));
 expect(pairing.enrollHubBrowser).toHaveBeenCalledTimes(1);
 expect(pairing.enrollHubBrowser.mock.calls[0][0]).toMatchObject(config);
 expect(device.connectHubDevice.mock.calls[0][0]).toMatchObject({hubOrigin:'https://hub.example',browserId});
});
it('a refused packaged key is held and not redeemed again on later wakes',async()=>{
 pairing.readPackagedHubConfig.mockImplementation(async()=>({hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Chrome'}));
 pairing.enrollHubBrowser.mockImplementation(async()=>{throw Object.assign(new Error('Hub device request was not authorized'),{status:403});});
 const api=chromeApi();
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 // Other keys (the self-update's retry schedule) may sit beside the hold.
 await vi.waitFor(()=>expect(api.storage.local.local.has('hubPackagedEnrollmentHold')).toBe(true));
 const hold=api.storage.local.local.get('hubPackagedEnrollmentHold') as {digest:string,reason:string};
 expect(hold.reason).toBe('refused');
 expect(hold.digest).toMatch(/^[0-9a-f]{64}$/u);
 api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(2));
 expect(pairing.enrollHubBrowser).toHaveBeenCalledTimes(1);
});
it('a pending result without close() does not break failure handling, and failures reconnect with backoff',async()=>{
 vi.spyOn(Math,'random').mockReturnValue(0);
 const unhandled=vi.fn();process.on('unhandledRejection',unhandled);
 try{
  // restore+connect reads connect (pending, no close()); the retry's read throws so fail() runs with that pending object.
  saved.read.mockImplementationOnce(async()=>record).mockImplementationOnce(async()=>record).mockImplementationOnce(async()=>{throw new Error('storage busy');}).mockImplementation(async()=>record);
  device.connectHubDevice.mockImplementationOnce(async()=>({state:'pending'})).mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
  vi.stubGlobal('chrome',chromeApi());
  await import('./hub-background.js');
  await vi.waitFor(()=>expect(device.connectHubDevice).toHaveBeenCalledTimes(2),{timeout:4000});
  expect(saved.read.mock.calls.length).toBeGreaterThanOrEqual(5);
  await new Promise((done)=>setTimeout(done,50));
  expect(unhandled).not.toHaveBeenCalled();
 }finally{process.off('unhandledRejection',unhandled);}
});
it('an automatic attempt queued before Stop does not undo the persisted Stop',async()=>{
 // restore() saw the record unstopped; by the time connect() re-reads it, Stop has persisted.
 saved.read.mockImplementationOnce(async()=>record).mockImplementation(async()=>({...record,stopped:true}));
 vi.stubGlobal('chrome',chromeApi());
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(2));
 await new Promise((done)=>setTimeout(done,50));
 expect(device.connectHubDevice).not.toHaveBeenCalled();
 expect(saved.setStopped).not.toHaveBeenCalled();
});
const settings={id:'ext',url:'chrome-extension://id/hub-settings.html'};
it('Stop while an automatic connect is still reading the record wins',async()=>{
 let release!:(value:unknown)=>void;const inFlight=new Promise((done)=>{release=done;});
 saved.read.mockImplementationOnce(async()=>record).mockImplementationOnce(()=>inFlight).mockImplementation(async()=>({...record,stopped:true}));
 const api=chromeApi();vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(2));
 const reply=vi.fn();
 expect(api.runtime.onMessage.addListener.mock.calls[0][0]({type:'hub.stop'},settings,reply)).toBe(true);
 await vi.waitFor(()=>expect(reply).toHaveBeenCalledWith({ok:true}));
 release(record);
 await new Promise((done)=>setTimeout(done,50));
 expect(device.connectHubDevice).not.toHaveBeenCalled();
 expect(saved.setStopped.mock.calls).toEqual([[true]]);
});
it('Stop on an unpaired browser keeps the packaged key from enrolling on later wakes',async()=>{
 pairing.readPackagedHubConfig.mockImplementation(async()=>({hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Chrome'}));
 pairing.enrollHubBrowser.mockImplementation(async()=>{throw new Error('Hub unavailable');});
 const api=chromeApi();vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(pairing.enrollHubBrowser).toHaveBeenCalledTimes(1));
 const reply=vi.fn();
 api.runtime.onMessage.addListener.mock.calls[0][0]({type:'hub.stop'},settings,reply);
 await vi.waitFor(()=>expect(reply).toHaveBeenCalledWith({ok:true}));
 expect((api.storage.local.local.get('hubPackagedEnrollmentHold') as {reason:string}).reason).toBe('stopped');
 pairing.enrollHubBrowser.mockClear();
 // Let the failed attempt's backoff (at most 1 s) lapse so the alarm restore really runs.
 await new Promise((done)=>setTimeout(done,1100));
 const reads=saved.read.mock.calls.length;
 api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
 await vi.waitFor(()=>expect(saved.read.mock.calls.length).toBe(reads+1));
 await new Promise((done)=>setTimeout(done,50));
 expect(pairing.enrollHubBrowser).not.toHaveBeenCalled();
});
it('a Connect queued before Stop does not run after it',async()=>{
 let release!:(value:unknown)=>void;const busy=new Promise((done)=>{release=done;});
 const stoppedRecord={...record,stopped:true};
 saved.read.mockImplementationOnce(()=>busy).mockImplementation(async()=>stoppedRecord);
 const api=chromeApi();vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(1));
 const listener=api.runtime.onMessage.addListener.mock.calls[0][0];
 const connected=vi.fn();const stopped=vi.fn();
 listener({type:'hub.connect'},settings,connected);
 listener({type:'hub.stop'},settings,stopped);
 await vi.waitFor(()=>expect(stopped).toHaveBeenCalledWith({ok:true}));
 release(stoppedRecord);
 await vi.waitFor(()=>expect(connected).toHaveBeenCalled());
 expect(device.connectHubDevice).not.toHaveBeenCalled();
 expect(saved.setStopped.mock.calls).toEqual([[true]]);
});
it('an unreadable enrollment hold fails closed on automatic wakes',async()=>{
 pairing.readPackagedHubConfig.mockImplementation(async()=>({hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Chrome'}));
 const api=chromeApi();api.storage.local.get=async()=>{throw new Error('storage unavailable');};
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(1));
 await new Promise((done)=>setTimeout(done,50));
 expect(pairing.enrollHubBrowser).not.toHaveBeenCalled();
});
it('Remove keeps the stopped pairing when the enrollment hold cannot be saved',async()=>{
 pairing.readPackagedHubConfig.mockImplementation(async()=>({hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Chrome'}));
 const stoppedRecord={...record,stopped:true};
 const remove=vi.fn(async()=>null);
 Object.assign(saved,{remove});
 saved.read.mockImplementation(async()=>stoppedRecord);
 const api=chromeApi();api.storage.local.set=async()=>{throw new Error('storage unavailable');};
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(1));
 const reply=vi.fn();
 api.runtime.onMessage.addListener.mock.calls[0][0]({type:'hub.remove'},settings,reply);
 await vi.waitFor(()=>expect(reply).toHaveBeenCalled());
 expect(reply.mock.calls[0][0].ok).toBe(false);
 expect(remove).not.toHaveBeenCalled();
});

// The unpacked folder as Chrome serves it to fetch(chrome.runtime.getURL(...)).
async function servedFolder(version:string,extra:Record<string,string>={},manifestExtra:Record<string,unknown>={},afterIndex:Record<string,string>={}){
 const disk=new Map<string,string>([['manifest.json',JSON.stringify({manifest_version:3,name:'Agent Hub Browser',version,background:{service_worker:'hub-background.js',type:'module'},...manifestExtra})],['hub-background.js','// '+version],...Object.entries(extra)]);
 const files:Record<string,string>={};
 for(const [name,text] of disk){const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));files[name]=Array.from(digest,(b)=>b.toString(16).padStart(2,'0')).join('');}
 disk.set('hub-files.json',JSON.stringify({version,files}));
 for(const [name,text] of Object.entries(afterIndex))disk.set(name,text); // a copy changed after the index was written
 return vi.fn(async(url:string)=>{const text=disk.get(url.replace('chrome-extension://id/',''));
  return text===undefined?{ok:false,status:404}:{ok:true,status:200,arrayBuffer:async()=>new TextEncoder().encode(text).buffer,text:async()=>text};});
}
it('a newer folder reloads the worker once; the reloaded worker keeps its pairing and does not enroll again',async()=>{
 const config={hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Office'};
 pairing.readPackagedHubConfig.mockImplementation(async()=>config);
 saved.read.mockImplementation(async()=>record);
 device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
 const local=new Map<string,unknown>();
 vi.stubGlobal('fetch',await servedFolder('0.5.4'));
 const before=chromeApi([],local,'0.5.3');
 vi.stubGlobal('chrome',before);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(before.runtime.reload).toHaveBeenCalledTimes(1));
 expect(local.get('hubSelfUpdate')).toMatchObject({reloadedFor:'0.5.4',from:'0.5.3'});
 // chrome.runtime.reload(): a fresh worker from the new folder, same extension storage and IndexedDB.
 vi.resetModules();
 const after=chromeApi([],local,'0.5.4');
 vi.stubGlobal('chrome',after);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(device.connectHubDevice).toHaveBeenCalledTimes(2));
 expect(device.connectHubDevice.mock.calls[1][0]).toMatchObject({hubOrigin:'https://hub.example',browserId});
 expect(pairing.enrollHubBrowser).not.toHaveBeenCalled();
 expect(after.runtime.reload).not.toHaveBeenCalled();
});
it('a reloaded unpaired worker whose packaged key is held stays held',async()=>{
 const config={hubOrigin:'https://hub.example',enrollmentKey:'k'.repeat(43),label:'Office'};
 pairing.readPackagedHubConfig.mockImplementation(async()=>config);
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(config.enrollmentKey))),(b)=>b.toString(16).padStart(2,'0')).join('');
 const local=new Map<string,unknown>([['hubPackagedEnrollmentHold',{digest,reason:'removed'}],['hubSelfUpdate',{reloadedFor:'0.5.4',from:'0.5.3',at:1}]]);
 vi.stubGlobal('fetch',await servedFolder('0.5.4'));
 const api=chromeApi([],local,'0.5.4');
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.read).toHaveBeenCalled());
 await new Promise((resolve)=>setTimeout(resolve,20));
 expect(pairing.enrollHubBrowser).not.toHaveBeenCalled();
 expect(local.get('hubPackagedEnrollmentHold')).toEqual({digest,reason:'removed'});
 expect(api.runtime.reload).not.toHaveBeenCalled();
});
it('tabs the owner paused stay paused through the self-reload (chrome.storage.session does not survive it)',async()=>{
 saved.read.mockImplementation(async()=>record);
 device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
 const local=new Map<string,unknown>();
 vi.stubGlobal('fetch',await servedFolder('0.5.4'));
 const before=chromeApi([],local,'0.5.3',new Map([['deniedTabIdsV1',[7]]]));
 const bank=[{id:7,windowId:1,groupId:-1,url:'https://bank.example/',status:'complete',incognito:false}] as never;
 before.tabs.query=async()=>bank;
 (before.tabs as Record<string,unknown>).get=async(id:number)=>({...(bank as unknown as {id:number}[]).find((tab)=>tab.id===id)});
 vi.stubGlobal('chrome',before);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(before.runtime.reload).toHaveBeenCalledTimes(1));
 expect(local.get('hubSelfUpdatePausedTabs')).toMatchObject({ids:[7]});
 vi.resetModules();
 const after=chromeApi([],local,'0.5.4',new Map()); // session storage cleared by the reload
 // After the reload the tab shows a restricted page (or was discarded): it is re-paused by identity.
 const restricted=[{id:7,windowId:1,groupId:-1,url:'chrome://settings/',status:'complete',incognito:false,discarded:true}] as never;
 after.tabs.query=async()=>restricted;
 (after.tabs as Record<string,unknown>).get=async()=>({...(restricted as unknown as object[])[0]});
 vi.stubGlobal('chrome',after);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(after.storage.session.session.get('deniedTabIdsV1')).toEqual([7]));
 // The pause is in place before the new worker connects.
 await vi.waitFor(()=>expect(device.connectHubDevice).toHaveBeenCalledTimes(2));
 await vi.waitFor(()=>expect(local.has('hubSelfUpdatePausedTabs')).toBe(false));
 // The new worker's background retries (jittered backoff, at most 1 s) can outlive the test;
 // let them settle while chrome is still stubbed.
 await new Promise((resolve)=>setTimeout(resolve,1500));
});
it('0.5.4 self-update keeps the pairing; after the Hub flips its origin the worker moves to the packaged alias without enrolling again',async()=>{
 const OLD='https://hub.k8s.tele-agent.site',NEW='https://hub.k8s.ai-nd.co';
 // The packaged primary may differ from the stored origin: a paired browser never enrolls because of it.
 pairing.readPackagedHubConfig.mockImplementation(async()=>({hubOrigin:NEW,enrollmentKey:'k'.repeat(43),label:'Office'}));
 const paired={...record,hubOrigin:OLD};
 saved.read.mockImplementation(async()=>paired);
 const relays=['https://browser-relay.k8s.tele-agent.site','https://browser-relay.k8s.ai-nd.co'];
 const origins=JSON.stringify({hubOrigins:[OLD,NEW],relayOrigins:relays});
 // The 0.5.4 folder as built: alias file and host_permissions both covered by hub-files.json.
 vi.stubGlobal('fetch',await servedFolder('0.5.4',{'hub-origins.json':origins},{host_permissions:[...[OLD,NEW,...relays].map((o)=>`${o}/*`)]}));
 const local=new Map<string,unknown>();
 const before=chromeApi([],local,'0.5.3');
 device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
 vi.stubGlobal('chrome',before);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(before.runtime.reload).toHaveBeenCalledTimes(1));
 expect(device.connectHubDevice.mock.calls[0][0]).toMatchObject({hubOrigin:OLD,browserId});
 // The reloaded 0.5.4 worker; the Hub now binds proofs to the new name.
 vi.resetModules();
 device.connectHubDevice.mockReset().mockImplementation(async(options:unknown)=>{
  if((options as {hubOrigin:string}).hubOrigin===OLD)throw Object.assign(new Error('Hub device request was not authorized'),{status:403,hubRoute:'tickets',hubError:'device_not_authorized'});
  return {state:'connecting',close(){},send(){}};
 });
 vi.spyOn(console,'warn').mockImplementation(()=>{});
 const after=chromeApi([],local,'0.5.4');
 vi.stubGlobal('chrome',after);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(saved.migrateHubOrigin).toHaveBeenCalledTimes(1));
 expect(device.connectHubDevice.mock.calls.map((call)=>(call[0] as {hubOrigin:string}).hubOrigin)).toEqual([OLD,NEW]);
 const calls=device.connectHubDevice.mock.calls.map((call)=>call[0] as {browserId:string,privateKey:unknown});
 expect(calls[1].browserId).toBe(browserId);expect(calls[1].privateKey).toBe(paired.privateKey);
 expect(saved.migrateHubOrigin.mock.calls[0][0]).toEqual({browserId,from:OLD,to:NEW,aliases:[OLD,NEW]});
 expect(pairing.enrollHubBrowser).not.toHaveBeenCalled();
 expect(after.runtime.reload).not.toHaveBeenCalled();
});
it('an alias file that does not match the folder index blocks the self-reload',async()=>{
 saved.read.mockImplementation(async()=>record);
 device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
 const origins=JSON.stringify({hubOrigins:['https://hub.k8s.tele-agent.site','https://hub.k8s.ai-nd.co'],relayOrigins:[]});
 vi.stubGlobal('fetch',await servedFolder('0.5.4',{'hub-origins.json':origins},{},{'hub-origins.json':origins.replace('ai-nd.co','evil.example')}));
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const api=chromeApi([],new Map(),'0.5.3');
 vi.stubGlobal('chrome',api);
 await import('./hub-background.js');
 await vi.waitFor(()=>expect(warn.mock.calls.some(([line])=>/0\.5\.4 but it is not complete \(hub-origins\.json/u.test(String(line)))).toBe(true));
 expect(api.runtime.reload).not.toHaveBeenCalled();
});
// v0.5.5: the update commit waits at most 60 s for the worker's serial queue.
const tab7=[{id:7,windowId:1,groupId:-1,url:'https://bank.example/',status:'complete',incognito:false}];
// Fake time advances 1 s per step while real I/O (the folder's SHA-256) gets turns in between.
async function advanceUntil(done:()=>boolean,limitSeconds=180){
 for(let i=0;i<limitSeconds&&!done();i++){await new Promise((resolve)=>setImmediate(resolve));await vi.advanceTimersByTimeAsync(1000);}
 expect(done()).toBe(true);
}
const lastOutcome=(local:Map<string,unknown>)=>(local.get('hubSelfUpdateLast') as {outcome?:string,target?:string}|undefined);
const queueBusyFor=(local:Map<string,unknown>,target:string)=>()=>lastOutcome(local)?.outcome==='queue-busy'&&lastOutcome(local)?.target===target;
function withTab7(api:ReturnType<typeof chromeApi>){
 api.tabs.query=async()=>tab7 as never;
 (api.tabs as Record<string,unknown>).get=async(id:number)=>{const tab=tab7.find((t)=>t.id===id);if(!tab)throw new Error('No tab');return {...tab};};
 return api;
}
it('0.5.5: a stuck queue holding an infobar Cancel ends the check as queue-busy (stored, named); once it drains the pause is carried and the worker reloads',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
 try{
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  let release!:(value:unknown)=>void;
  // The worker-start restore hangs in the serial queue (any await that never returns).
  saved.read.mockImplementationOnce(()=>new Promise((done)=>{release=done;})).mockImplementation(async()=>({...record,stopped:true}));
  const local=new Map<string,unknown>();
  vi.stubGlobal('fetch',await servedFolder('0.5.5'));
  const api=withTab7(chromeApi([],local,'0.5.4'));
  vi.stubGlobal('chrome',api);
  await import('./hub-background.js');
  await vi.waitFor(()=>expect(saved.read).toHaveBeenCalledTimes(1));
  // The owner clicks Cancel on Chrome's debugging infobar: a revocation queued behind the stuck task.
  api.debugger.onDetach.addListener.mock.calls[0][0]({tabId:7},'canceled_by_user');
  await advanceUntil(queueBusyFor(local,'0.5.5'));
  expect(String((local.get('hubSelfUpdateLast') as {reason:string}).reason)).toMatch(/serial queue did not reach the update step/u);
  expect(api.runtime.reload).not.toHaveBeenCalled();
  // The stuck task returns: the revocation settles (the tab is paused) and the abandoned step does nothing.
  release({...record,stopped:true});
  await vi.waitFor(()=>expect(api.storage.session.session.get('deniedTabIdsV1')).toEqual([7]));
  expect(api.runtime.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(61_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
  await vi.waitFor(()=>expect(api.runtime.reload).toHaveBeenCalledTimes(1));
  expect(local.get('hubSelfUpdatePausedTabs')).toMatchObject({ids:[7]});
 }finally{vi.useRealTimers();}
});
it('0.5.5: a revocation still settling outside the queue cancels the reload with the tab named; once it settles the worker reloads',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
 try{
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  saved.read.mockImplementation(async()=>({...record,stopped:true}));
  const local=new Map<string,unknown>();
  vi.stubGlobal('fetch',await servedFolder('0.5.4'));
  // Tab 7 is paused; Chrome replaces it with tab 8 (prerender/discard), and saving the moved pause hangs.
  const api=withTab7(chromeApi([],local,'0.5.4',new Map([['deniedTabIdsV1',[7]]])));
  vi.stubGlobal('chrome',api);
  await import('./hub-background.js');
  await advanceUntil(()=>lastOutcome(local)?.outcome==='current');
  let saveMoved!:()=>void;
  const set=api.storage.session.set;
  api.storage.session.set=(value:Record<string,unknown>)=>new Promise<void>((done)=>{saveMoved=()=>{void set(value).then(done);};});
  tab7[0]={...tab7[0],id:8};
  api.tabs.onReplaced.addListener.mock.calls[0][0](8,7);
  await vi.waitFor(()=>expect(typeof saveMoved).toBe('function'));
  vi.stubGlobal('fetch',await servedFolder('0.5.5'));
  await vi.advanceTimersByTimeAsync(61_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
  await advanceUntil(()=>lastOutcome(local)?.outcome==='cancelled');
  expect(String((local.get('hubSelfUpdateLast') as {reason:string}).reason)).toMatch(/tab revocation is still settling \(1; oldest: tab 8, \d+ s\)/u);
  expect(api.runtime.reload).not.toHaveBeenCalled();
  saveMoved();
  await vi.waitFor(()=>expect(api.storage.session.session.get('deniedTabIdsV1')).toEqual([8]));
  await vi.advanceTimersByTimeAsync(61_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
  await vi.waitFor(()=>expect(api.runtime.reload).toHaveBeenCalledTimes(1));
  expect(local.get('hubSelfUpdatePausedTabs')).toMatchObject({ids:[8]});
 }finally{vi.useRealTimers();tab7[0]={...tab7[0],id:7};}
});
it('0.5.5: a Stop still saving blocks the reload past the queue bound; the reload comes only after the Stop is saved',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
 try{
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  saved.read.mockImplementation(async()=>record);
  device.connectHubDevice.mockImplementation(async()=>({state:'connecting',close(){},send(){}}));
  const local=new Map<string,unknown>();
  vi.stubGlobal('fetch',await servedFolder('0.5.4'));
  const api=chromeApi([],local,'0.5.4');
  vi.stubGlobal('chrome',api);
  await import('./hub-background.js');
  await vi.waitFor(()=>expect(device.connectHubDevice).toHaveBeenCalledTimes(1));
  let saveStop!:()=>void;let persisted=false;
  saved.setStopped.mockImplementation((stopped:boolean)=>stopped?new Promise<void>((done)=>{saveStop=()=>{persisted=true;done();};}):Promise.resolve());
  saved.read.mockImplementation(async()=>persisted?{...record,stopped:true}:record);
  const reloadedWhileStopSaved:boolean[]=[];
  api.runtime.reload.mockImplementation(()=>{reloadedWhileStopSaved.push(persisted);});
  const reply=vi.fn();
  api.runtime.onMessage.addListener.mock.calls[0][0]({type:'hub.stop'},settings,reply);
  await vi.waitFor(()=>expect(typeof saveStop).toBe('function'));
  vi.stubGlobal('fetch',await servedFolder('0.5.5'));
  await vi.advanceTimersByTimeAsync(61_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
  await advanceUntil(queueBusyFor(local,'0.5.5'));
  expect(api.runtime.reload).not.toHaveBeenCalled();
  expect(String((local.get('hubSelfUpdateLast') as {reason:string}).reason)).toMatch(/waited 60 s for a Stop to finish/u);
  saveStop();
  await vi.waitFor(()=>expect(reply).toHaveBeenCalledWith({ok:true}));
  // The abandoned step runs now and must do nothing: a status request queued after it proves the queue drained.
  const status=vi.fn();
  api.runtime.onMessage.addListener.mock.calls[0][0]({type:'hub.status'},settings,status);
  await advanceUntil(()=>status.mock.calls.length>0);
  expect(api.runtime.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(61_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({name:'hub-reconnect'});
  await vi.waitFor(()=>expect(api.runtime.reload).toHaveBeenCalledTimes(1));
  expect(reloadedWhileStopSaved).toEqual([true]);
  expect(saved.setStopped.mock.calls.at(-1)).toEqual([true]);
 }finally{vi.useRealTimers();}
});
