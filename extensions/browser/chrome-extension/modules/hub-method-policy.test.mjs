import test from "node:test";
import assert from "node:assert/strict";
import { isHubNativeCommand, isHubNativeFrameWithinByteLimit } from "./hub-method-policy.js";

const cdp = (method, params = {}) => ({ type: "cdp", tabId: 7, method, params });
test("native wire policy excludes browser control outside guarded adapters", () => {
  assert.equal(isHubNativeCommand(cdp("Runtime.evaluate", { expression: "document.title" })), true);
  assert.equal(isHubNativeCommand(cdp("Storage.getCookies",{browserContextId:"foreign"})),false);
  for (const method of ["Browser.close", "Target.createBrowserContext", "Security.setIgnoreCertificateErrors"]) {
    assert.equal(isHubNativeCommand(cdp(method)), false);
  }
  for (const frame of [cdp("Page.addScriptToEvaluateOnNewDocument",{source:"",worldName:"__playwright_utility_world__"}),
    cdp("Page.createIsolatedWorld",{frameId:"root",worldName:"utility",grantUniveralAccess:true}),
    cdp("Runtime.addBinding",{name:"__playwright__binding__"}),cdp("Fetch.enable",{patterns:[{urlPattern:"*"}]}),
    cdp("Network.enable"),cdp("Runtime.callFunctionOn",{functionDeclaration:"function(){}",objectId:"utility",arguments:[{value:[true]}],awaitPromise:true,userGesture:true})]) {
    assert.equal(isHubNativeCommand(frame),true);
  }
});

test("native browser interaction validates parameter shapes rather than allowing arbitrary methods", () => {
  for (const command of [cdp("Input.dispatchMouseEvent", {type:"mousePressed",x:12,y:25,button:"left",clickCount:1}),
    cdp("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13}),
    cdp("Input.insertText",{text:"test input"}),cdp("Page.captureScreenshot",{format:"png"}),
    cdp("Page.navigate",{url:"https://task.example/"}),cdp("Page.reload"),{type:"closeTab",tabId:7},{type:"activateTab",tabId:7}]) {
    assert.equal(isHubNativeCommand(command),true);
  }
  for (const command of [cdp("Input.dispatchMouseEvent",{type:"mousePressed",x:NaN,y:1}),
    cdp("Input.dispatchKeyEvent",{type:"keyDown",commands:[123]}),
    cdp("Page.reload",{scriptToEvaluateOnLoad:"persistent()"}),
    cdp("Page.captureScreenshot",{clip:{x:0,y:0,width:-1,height:20,scale:1}})]) assert.equal(isHubNativeCommand(command),false);
});
test("agent cannot supply a native sequence and device requires the relay-assigned sequence", () => {
  const frame={...cdp("Page.enable"),seq:1};
  assert.equal(isHubNativeCommand(frame),false);
  assert.equal(isHubNativeCommand(frame,{assignedSeq:true}),true);
  assert.equal(isHubNativeCommand(cdp("Page.enable"),{assignedSeq:true}),false);
  assert.equal(isHubNativeCommand({type:"createTab",url:"https://task.example",background:true}),true);
  assert.equal(isHubNativeCommand({type:"createTab",url:"https://task.example",openerTabId:123}),false);
});


test("installed Playwright initialization and execution shapes pass the wire boundary", () => {
  // coreBundle.js CRPage._initialize and CRExecutionContext (installed Playwright
  // 1.63.0 layout): these are real engine calls, not a replacement action API.
  for (const frame of [cdp("Log.enable"),cdp("Page.setLifecycleEventsEnabled",{enabled:true}),
    cdp("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:true,flatten:true}),
    cdp("Runtime.evaluate",{expression:"utilityScript",contextId:1}),
    cdp("Runtime.getProperties",{objectId:"handle",ownProperties:true})]) assert.equal(isHubNativeCommand(frame),true);
  assert.equal(isHubNativeCommand(cdp("Target.setAutoAttach",{autoAttach:false,waitForDebuggerOnStart:false,flatten:true})),true);
  assert.equal(isHubNativeCommand(cdp("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:false,flatten:true,filter:[{type:"browser",exclude:true},{type:"tab",exclude:true},{}]})),true);
  assert.equal(isHubNativeCommand(cdp("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:true,flatten:true,filter:[{untrusted:true}]})),false);
  assert.equal(isHubNativeCommand(cdp("Runtime.callFunctionOn",{functionDeclaration:"function(){}",arguments:[{value:"x".repeat(1024*1024+1)}]})),true);
});

// Auditable compatibility table. Source: installed playwright-core 1.63.0,
// lib/coreBundle.js CRPage._initialize (37594–37670), CRExecutionContext
// (35578–35630), CRNetworkManager (36038–36533), CRPDF (36725), JSCoverage
// and CSSCoverage (35140–35282). Target forwarding owner:
// extension-relay/relay-bridge.ts handleSessionScopedRequest → sessions.send.
const nativeFlows = {
  initialization: [
    ["Page.enable",{}],["Page.getFrameTree",{}],["Log.enable",{}],
    ["Page.setLifecycleEventsEnabled",{enabled:true}],["Runtime.enable",{}],
    ["Page.createIsolatedWorld",{frameId:"frame",grantUniveralAccess:true,worldName:"utility"}],
    ["Page.addScriptToEvaluateOnNewDocument",{source:"",worldName:"utility"}],
    ["Network.enable",{}],["Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:true,flatten:true}],
    ["Runtime.runIfWaitingForDebugger",{}],["Emulation.setFocusEmulationEnabled",{enabled:true}],
  ],
  handlesAndEvaluation: [
    ["Runtime.evaluate",{expression:"utilityScript",contextId:1}],
    ["Runtime.callFunctionOn",{functionDeclaration:"function(...args){}",objectId:"utility",arguments:[{objectId:"utility"},{value:{n:1}},{objectId:"element"}],returnByValue:false,awaitPromise:true,userGesture:true}],
    ["Runtime.getProperties",{objectId:"element",ownProperties:true}],["Runtime.releaseObject",{objectId:"element"}],
    ["DOM.describeNode",{objectId:"element"}],["DOM.resolveNode",{backendNodeId:1,executionContextId:1}],
  ],
  navigationAndInteraction: [
    ["Page.navigate",{url:"https://task.example/",frameId:"frame",referrerPolicy:"unsafeUrl"}],
    ["Page.getNavigationHistory",{}],["Page.navigateToHistoryEntry",{entryId:1}],["Page.reload",{}],
    ["Input.dispatchKeyEvent",{type:"rawKeyDown",key:"a",code:"KeyA",windowsVirtualKeyCode:65,commands:["selectAll"]}],
    ["Input.dispatchMouseEvent",{type:"mouseMoved",x:1,y:2,buttons:0,modifiers:0}],
    ["DOM.scrollIntoViewIfNeeded",{objectId:"element",rect:{x:0,y:0,width:10,height:10}}],
    ["DOM.setFileInputFiles",{objectId:"input",files:["/synthetic/upload.txt"]}],
    ["Page.handleJavaScriptDialog",{accept:true,promptText:"fixture"}],
  ],
  routingAndResponses: [
    ["Fetch.enable",{handleAuthRequests:true,patterns:[{urlPattern:"*",requestStage:"Request"}]}],
    ["Fetch.continueRequest",{requestId:"allowed",url:"https://task.example/",method:"POST",postData:"eA==",headers:[{name:"x-test",value:"yes"}]}],
    ["Fetch.fulfillRequest",{requestId:"allowed",responseCode:200,body:"eA==",responseHeaders:[{name:"content-type",value:"text/plain"}]}],
    ["Fetch.continueWithAuth",{requestId:"allowed",authChallengeResponse:{response:"Default"}}],
    ["Network.getResponseBody",{requestId:"allowed"}],
    ["Network.loadNetworkResource",{url:"https://task.example/",frameId:"frame",options:{disableCache:false,includeCredentials:true}}],
  ],
  screenshotsPdfAndTrace: [
    ["Page.captureScreenshot",{format:"png",clip:{x:0,y:0,width:100,height:100,scale:1},captureBeyondViewport:true}],
    ["Page.printToPDF",{transferMode:"ReturnAsStream",landscape:false,displayHeaderFooter:false,printBackground:true,scale:1,paperWidth:8.5,paperHeight:11}],
    ["IO.read",{handle:"generated-stream"}],["IO.close",{handle:"generated-stream"}],
    ["Page.startScreencast",{format:"jpeg",quality:80,maxWidth:800,maxHeight:600}],
    ["Page.screencastFrameAck",{sessionId:1}],["Page.stopScreencast",{}],
    ["Runtime.addBinding",{name:"__playwright__binding__"}],
  ],
  coverageAndDomSnapshot: [
    ["Profiler.enable",{}],["Profiler.startPreciseCoverage",{callCount:true,detailed:true}],
    ["Debugger.enable",{}],["Debugger.setSkipAllPauses",{skip:true}],
    ["Debugger.setPauseOnExceptions",{state:"none"}],["Debugger.setAsyncCallStackDepth",{maxDepth:32}],
    ["Debugger.setBlackboxPatterns",{patterns:["/node_modules/"]}],
    ["Debugger.getScriptSource",{scriptId:"observed-script"}],["Debugger.resume",{}],
    ["Profiler.takePreciseCoverage",{}],["Profiler.stopPreciseCoverage",{}],["Profiler.disable",{}],["Debugger.disable",{}],
    ["DOM.enable",{}],["CSS.enable",{}],["CSS.startRuleUsageTracking",{}],
    ["CSS.getStyleSheetText",{styleSheetId:"observed-style"}],["CSS.stopRuleUsageTracking",{}],
    ["DOMSnapshot.captureSnapshot",{computedStyles:["display","visibility"],includePaintOrder:true,includeDOMRects:true}],
    ["HeapProfiler.collectGarbage",{}],
  ],
};
for (const [flow, commands] of Object.entries(nativeFlows)) test(`native engine flow: ${flow}`, () => {
  for (const [method, params] of commands) assert.equal(isHubNativeCommand(cdp(method,params)),true,method);
});


test("native budget uses UTF-8 wire bytes at the inclusive limit",()=>{
  const frame=cdp("Runtime.callFunctionOn",{functionDeclaration:"function(value){return value}",arguments:[{value:"é😀"}]});
  const bytes=new TextEncoder().encode(JSON.stringify(frame)).byteLength;
  assert.ok(bytes>JSON.stringify(frame).length);
  assert.equal(isHubNativeFrameWithinByteLimit(frame,bytes),true);
  assert.equal(isHubNativeFrameWithinByteLimit(frame,bytes-1),false);
  const cycle={};cycle.self=cycle;
  assert.equal(isHubNativeFrameWithinByteLimit(cycle),false);
});

test("original OpenClaw role, aria, element-reference and cancellation methods pass the native boundary",()=>{
  // Source owners: pw-tools-core.snapshot.ts:190, cdp-role-snapshot.ts:203–225,
  // pw-session.page-cdp.ts:76–94/174, pw-session-actions.ts:207 and navigation fence.
  for(const [method,params] of [
    ["Accessibility.enable",{}],["Accessibility.getFullAXTree",{}],
    ["Accessibility.getFullAXTree",{frameId:"root",depth:20}],
    ["Accessibility.queryAXTree",{backendNodeId:42}],
    ["Accessibility.getPartialAXTree",{backendNodeId:42,fetchRelatives:true}],
    ["DOM.performSearch",{query:"[data-openclaw-capture-fixture]",includeUserAgentShadowDOM:true}],
    ["DOM.getSearchResults",{searchId:"native-search",fromIndex:0,toIndex:1}],
    ["DOM.discardSearchResults",{searchId:"native-search"}],
    ["DOM.pushNodesByBackendIdsToFrontend",{backendNodeIds:[42,43]}],
    ["Runtime.terminateExecution",{}],["Page.stopLoading",{}],
  ])assert.equal(isHubNativeCommand(cdp(method,params)),true,method);
});


test("exact cached Playwright 1.64.1 Chromium initialization additions remain native-compatible",()=>{
  // Exact 1.64.1 coreBundle.js: CRExecutionContext 36936+, CRPage _initialize
  // 38975–39065. The only new target-scoped literal versus audited 1.63 is
  // Inspector.enable; optional Browser/global exclusions stay bridge-owned.
  for(const [method,params] of [
    ["Inspector.enable",{}],["Network.setBypassServiceWorker",{bypass:true}],
    ["Page.createIsolatedWorld",{frameId:"frame",grantUniveralAccess:true,worldName:"__playwright_utility_world__"}],
    ["Runtime.callFunctionOn",{functionDeclaration:"function(...args){}",objectId:"utility",arguments:[{objectId:"utility"},{value:[true]},{objectId:"element"}],returnByValue:false,awaitPromise:true,userGesture:true}],
  ])assert.equal(isHubNativeCommand(cdp(method,params)),true,method);
});

test("original Playwright page identity helper reads only its own native session target",()=>{
  assert.equal(isHubNativeCommand(cdp("Target.getTargetInfo",{})),true);
  assert.equal(isHubNativeCommand(cdp("Target.getTargetInfo",{targetId:"other-target"})),false);
});

// Exact Playwright1.64.1 CRInput move/down fields; force is native pressure.
test("original Playwright mouse pressure passes without accepting invalid pressure", () => {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    for (const force of [0, 0.5, 1]) assert.equal(isHubNativeCommand(cdp("Input.dispatchMouseEvent", {type,x:12,y:25,button:"left",buttons:1,modifiers:0,force})), true);
  }
  for (const force of [-1,1.1,NaN,Infinity,"0.5",null]) assert.equal(isHubNativeCommand(cdp("Input.dispatchMouseEvent",{type:"mousePressed",x:12,y:25,force})), false);
});
