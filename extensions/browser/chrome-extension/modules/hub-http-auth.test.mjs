import test from "node:test";
import assert from "node:assert/strict";
import { hubCommandId } from "./hub-command-id.js";
import { createHubLeaveGuard } from "./hub-leave-guard.js";
import { isHubNativeCommand } from "./hub-method-policy.js";
import { createHubSession } from "./hub-session.js";
import { createRelayCommandHandler } from "./relay-command-handler.js";
import { createRelayDebugger } from "./relay-debugger.js";
import { createTabAccessPolicy } from "./tab-access.js";
import { registerTabAccessEvents } from "./tab-access-events.js";

const FOREIGN = "Cannot access a chrome-extension:// URL of different extension";
const browserId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const actor = { machineId: "a".repeat(64), agent: "test" };
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    removeListener: (listener) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    emit: (...args) => { for (const listener of [...listeners]) listener(...args); },
  };
}

/**
 * Synthetic Chrome with Chrome's leave-prompt rules: a tab whose page has a
 * beforeunload handler does not close or navigate until its prompt is answered,
 * and the debugger reports the prompt only to a session with Page enabled.
 */
function fakeChrome({ attachErrors = [], reloadStarts = true, refuseAnswer = false } = {}) {
  const tabs = new Map();
  const calls = { attach: 0, detach: 0, reload: [], removed: [], commands: [] };
  const pageEnabled = new Set();
  const prompts = new Map(); // tabId -> { type, proceed }
  const onUpdated = event();
  const onEvent = event();
  const onRemoved = event();
  const snapshot = (id) => ({ ...tabs.get(id) });
  const update = (id, change) => {
    Object.assign(tabs.get(id), change);
    onUpdated.emit(id, change, snapshot(id));
  };
  const openDialog = (tabId, type, message = "") => new Promise((proceed) => {
    prompts.set(tabId, { type, proceed });
    if (pageEnabled.has(tabId)) onEvent.emit({ tabId }, "Page.javascriptDialogOpening", { type, message, url: tabs.get(tabId)?.url });
  });
  // Resolves once the page lets the tab go (immediately without a handler).
  const leave = async (tabId) => {
    if (!tabs.get(tabId)?.beforeunload) return true;
    return openDialog(tabId, "beforeunload");
  };
  const chrome = {
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return snapshot(id);
      },
      query: async () => [...tabs.keys()].map(snapshot),
      create: async ({ url }) => {
        const id = 10 + tabs.size;
        tabs.set(id, { id, windowId: 1, groupId: -1, url, status: "complete", incognito: false });
        return snapshot(id);
      },
      reload: async (id) => {
        calls.reload.push(id);
        if (!reloadStarts) return;
        update(id, { status: "loading" });
        setTimeout(() => tabs.has(id) && update(id, { status: "complete" }), 5);
      },
      remove: async (id) => {
        if (!(await leave(id))) return; // a cancelled prompt keeps the tab
        calls.removed.push(id);
        tabs.delete(id);
        pageEnabled.delete(id);
        onRemoved.emit(id, {});
      },
      group: async () => 5,
      update: async () => ({}),
      ungroup: async () => {},
      onUpdated,
      onRemoved,
      onReplaced: event(),
    },
    tabGroups: { query: async () => [], update: async () => ({}), get: async () => ({ id: 5, title: "Agent Hub" }),
      onUpdated: event(), onRemoved: event() },
    windows: { update: async () => ({}) },
    debugger: {
      attach: async () => {
        calls.attach++;
        const message = attachErrors.shift();
        if (message) throw new Error(message);
      },
      detach: async () => { calls.detach++; },
      getTargets: async () => [],
      sendCommand: async (target, method, params) => {
        calls.commands.push({ tabId: target.tabId, method, params });
        if (method === "Target.getTargetInfo") return { targetInfo: { targetId: `target-${target.tabId}` } };
        if (method === "Page.enable") { pageEnabled.add(target.tabId); return {}; }
        if (method === "Page.handleJavaScriptDialog") {
          const prompt = prompts.get(target.tabId);
          if (!prompt) throw new Error("No dialog is showing");
          if (refuseAnswer) throw new Error("Could not handle the dialog");
          prompts.delete(target.tabId);
          onEvent.emit({ tabId: target.tabId }, "Page.javascriptDialogClosed", { result: params.accept, userInput: "" });
          prompt.proceed(params.accept);
          return {};
        }
        if (method === "Page.navigate") {
          if (!(await leave(target.tabId))) return { frameId: "F", errorText: "net::ERR_ABORTED" };
          update(target.tabId, { url: params.url, status: "loading" });
          return { frameId: "F", loaderId: "L2" };
        }
        if (method === "Page.reload") {
          // Chrome answers Page.reload at once; the prompt and load follow.
          void leave(target.tabId).then((go) => go && tabs.has(target.tabId) && update(target.tabId, { status: "loading" }));
          return {};
        }
        return { ok: method };
      },
      onEvent,
      onDetach: event(),
    },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    extension: { isAllowedFileSchemeAccess: async () => false, isAllowedIncognitoAccess: async () => false },
  };
  // A dialog the page (or the user) opens on its own.
  const pageDialog = (tabId, type, message) => { void openDialog(tabId, type, message); };
  return { chrome, tabs, calls, prompts, update, pageDialog };
}

/** The Hub-mode composition from hub-background.js, without the socket. */
async function hubHarness(options) {
  const fake = fakeChrome(options);
  const previous = globalThis.chrome;
  globalThis.chrome = fake.chrome;
  const policy = createTabAccessPolicy({ groupTitle: "Agent Hub", allowIncognito: true, getGroupColor: async () => "blue" });
  const accessReady = policy.initialize("all", false);
  const debuggerOwner = createRelayDebugger({ policy, requireAutomationAllowed: async () => {},
    reloadRecovery: { completeTimeoutMs: 200, retryDelayMs: 10, pollMs: 1 } });
  const leaveGuard = createHubLeaveGuard({ chromeApi: fake.chrome, lingerMs: 200, closeTimeoutMs: 300 });
  let manager;
  registerTabAccessEvents({ accessReady, policy, attachments: debuggerOwner.attachments,
    nativeDetached: debuggerOwner.nativeDetached, send: (frame) => manager?.event(frame), scheduleTabsSync: () => {},
    detachDebugger: debuggerOwner.detach, pauseTab: async () => {}, removeTabFromOpenClawGroup: async () => {},
    runAccessMutation: (operation) => operation(), interceptEvent: leaveGuard.intercept });
  await accessReady;
  policy.setEnabled(true);
  const sent = [];
  manager = createHubSession({ browserId, send: (frame) => sent.push(frame), now: () => 1_000,
    validateCommand: (frame) => isHubNativeCommand(frame, { assignedSeq: true }),
    inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession: (hooks) => {
      const owner = debuggerOwner.createOwner(() => hooks.isCurrent());
      const dispatch = createRelayCommandHandler({ ...hooks, isCurrent: owner.isCurrent,
        attachDebugger: owner.attach, detachDebugger: owner.detach, captureDebugger: owner.capture,
        captureAccess: (tabId, method) => policy.capture(tabId, method), requireAccessibleTab: owner.requireTab,
        requireNavigatedTab: (tabId, epoch) => owner.requireTab(tabId, epoch, true),
        createTab: (frame, operation) => policy.createTab(frame, operation),
        focusWindowForTab: async () => {}, scheduleTabsSync: () => {},
        guardNavigation: leaveGuard.navigation, closeTab: leaveGuard.close,
        navigateTab: (tabId, epoch, params, current, sendCommand) => {
          const native = debuggerOwner.attachments.get(tabId);
          return policy.navigateTab(tabId, epoch, params,
            () => debuggerOwner.attachments.get(tabId) === native ? native?.epoch : undefined,
            current, sendCommand);
        } });
      return { dispatch, retire: () => owner.retire() };
    } });
  await manager.receive({ v: 1, type: "session.start", browserId, sessionId, epoch: 1, grantVersion: 1, actor });
  let counter = 0;
  // Resolves with the command's reply; never waits for the reply beyond the timeout.
  const run = async (params, timeoutMs = 2_000) => {
    const commandId = hubCommandId(sessionId, ++counter);
    void manager.receive({ v: 1, type: "command", browserId, sessionId, epoch: 1, grantVersion: 1, actor,
      commandId, deadline: 20_000, admissionDeadline: 20_000,
      method: "relay.command", params: { seq: counter, ...params } }).catch(() => {});
    const until = performance.now() + timeoutMs;
    for (;;) {
      const reply = sent.find((frame) => frame.type === "result" && frame.commandId === commandId);
      if (reply) {
        if (reply.error) throw new Error(reply.error.message);
        return reply.result;
      }
      if (performance.now() > until) throw new Error(`no reply to ${params.type} within ${timeoutMs} ms (hung)`);
      await tick();
    }
  };
  const forwarded = (method) => sent.filter((frame) => frame.type === "event" && frame.frame?.method === method);
  const answers = (tabId) => fake.calls.commands.filter((call) => call.method === "Page.handleJavaScriptDialog" && call.tabId === tabId);
  const page = (id, extra = {}) => fake.tabs.set(id, { id, windowId: 1, groupId: -1, url: `https://bank.example/form-${id}`,
    status: "complete", incognito: false, ...extra });
  return { ...fake, policy, debuggerOwner, leaveGuard, manager, run, forwarded, answers, page, sent,
    restore: async () => { await manager.stop().catch(() => {}); globalThis.chrome = previous; } };
}

// HTTP auth (Basic/Digest/NTLM) through the existing cdp passthrough: the agent enables
// Fetch with handleAuthRequests, receives Fetch.authRequired as a cdpEvent and answers with
// Fetch.continueWithAuth. Playwright's context.setHTTPCredentials (the engine's
// setHttpCredentialsViaPlaywright) sends exactly these frames.
// Synthetic passthrough coverage: the fake debugger does not model Chrome's Fetch state machine;
// the agent-side engine's per-stage pause ownership is tested in src/browser/extension-relay.
const SECRET = "s3cr3t-pa55word";
function quietConsole() {
  const lines = [];
  const saved = {};
  for (const name of ["log", "info", "warn", "error", "debug"]) {
    saved[name] = console[name];
    console[name] = (...args) => lines.push(args.map((arg) => (arg instanceof Error ? arg.stack : typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  }
  return { lines, restore: () => Object.assign(console, saved) };
}

test("hub-method-policy admits the Fetch auth frames an agent needs, credentials included", () => {
  const frame = (method, params) => ({ type: "cdp", tabId: 3, method, params, seq: 1 });
  assert.equal(isHubNativeCommand(frame("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] }), { assignedSeq: true }), true);
  for (const authChallengeResponse of [
    { response: "ProvideCredentials", username: "agent", password: SECRET },
    { response: "CancelAuth" },
    { response: "Default" },
  ]) {
    assert.equal(isHubNativeCommand(frame("Fetch.continueWithAuth", { requestId: "interception-job-1.0", authChallengeResponse }), { assignedSeq: true }), true);
  }
  assert.equal(isHubNativeCommand(frame("Fetch.continueRequest", { requestId: "interception-job-2.0" }), { assignedSeq: true }), true);
  // requestId stays mandatory and bounded.
  assert.equal(isHubNativeCommand(frame("Fetch.continueWithAuth", { authChallengeResponse: { response: "Default" } }), { assignedSeq: true }), false);
});

test("an agent answers a Basic-auth challenge on its tab: authRequired reaches it, continueWithAuth reaches Chrome, nothing is logged", async () => {
  const logs = quietConsole();
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Fetch.enable",
      params: { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] } }), { ok: "Fetch.enable" });
    const enable = h.calls.commands.find((call) => call.method === "Fetch.enable");
    assert.deepEqual(enable, { tabId: 3, method: "Fetch.enable", params: { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] } });
    // Chrome pauses the request, then (on 401 + WWW-Authenticate) asks for credentials.
    const request = { url: "https://intranet.example/", method: "GET", headers: {} };
    // Chrome's order: the request pauses, the agent continues it, the server answers 401 with
    // WWW-Authenticate, and only then does Chrome ask for credentials on the same request id.
    h.chrome.debugger.onEvent.emit({ tabId: 3 }, "Fetch.requestPaused", { requestId: "interception-job-1.0", request, frameId: "F", resourceType: "Document" });
    await tick();
    assert.equal(h.forwarded("Fetch.requestPaused").length, 1);
    await h.run({ type: "cdp", tabId: 3, method: "Fetch.continueRequest", params: { requestId: "interception-job-1.0" } });
    assert.equal(h.forwarded("Fetch.authRequired").length, 0);
    h.chrome.debugger.onEvent.emit({ tabId: 3 }, "Fetch.authRequired", { requestId: "interception-job-1.0", request, frameId: "F", resourceType: "Document",
      authChallenge: { source: "Server", origin: "https://intranet.example", scheme: "basic", realm: "Staff" } });
    await tick();
    const challenge = h.forwarded("Fetch.authRequired");
    assert.equal(challenge.length, 1);
    assert.deepEqual(challenge[0].frame.params.authChallenge, { source: "Server", origin: "https://intranet.example", scheme: "basic", realm: "Staff" });
    assert.equal(challenge[0].frame.type, "cdpEvent");
    const answer = { requestId: "interception-job-1.0", authChallengeResponse: { response: "ProvideCredentials", username: "agent", password: SECRET } };
    await h.run({ type: "cdp", tabId: 3, method: "Fetch.continueWithAuth", params: answer });
    assert.deepEqual(h.calls.commands.filter((call) => call.method === "Fetch.continueWithAuth"), [{ tabId: 3, method: "Fetch.continueWithAuth", params: answer }]);
    // The only copies of the password are the command itself; the extension prints nothing with it.
    assert.equal(logs.lines.filter((line) => line.includes(SECRET)).length, 0);
    assert.equal(h.sent.filter((frame) => JSON.stringify(frame).includes(SECRET)).length, 0);
  } finally { logs.restore(); await h.restore(); }
});

test("a failed continueWithAuth error reaches the agent without echoing the credentials", async () => {
  const logs = quietConsole();
  const h = await hubHarness();
  const original = h.chrome.debugger.sendCommand;
  h.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Fetch.continueWithAuth") throw new Error("Invalid InterceptionId.");
    return original(target, method, params);
  };
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    await assert.rejects(h.run({ type: "cdp", tabId: 3, method: "Fetch.continueWithAuth",
      params: { requestId: "gone", authChallengeResponse: { response: "ProvideCredentials", username: "agent", password: SECRET } } }), /Invalid InterceptionId/u);
    assert.equal(logs.lines.filter((line) => line.includes(SECRET)).length, 0);
    assert.equal(h.sent.filter((frame) => JSON.stringify(frame).includes(SECRET)).length, 0);
  } finally { logs.restore(); await h.restore(); }
});
