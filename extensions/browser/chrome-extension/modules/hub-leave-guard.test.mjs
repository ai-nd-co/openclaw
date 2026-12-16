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
  return { ...fake, policy, debuggerOwner, leaveGuard, manager, run, forwarded, answers, page,
    restore: async () => { await manager.stop().catch(() => {}); globalThis.chrome = previous; } };
}

test("closeTab completes on a page whose beforeunload handler asks to confirm leaving", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 3 }), {});
    assert.deepEqual(h.calls.removed, [3]);
    assert.deepEqual(h.answers(3).map((call) => call.params), [{ accept: true }]);
    // The agent asked to leave: its own prompt is not reported as a blocking dialog.
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 0);
    assert.equal(h.forwarded("Page.javascriptDialogClosed").length, 0);
    assert.deepEqual(h.leaveGuard.guardedTabs(), []);
  } finally { await h.restore(); }
});

test("closeTab attaches an unattached tab (without a recovery reload) so its prompt can be answered", async () => {
  const h = await hubHarness();
  try {
    h.page(4, { beforeunload: true });
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 4 }), {});
    assert.deepEqual(h.calls.removed, [4]);
    assert.equal(h.calls.attach, 1);
    const methods = h.calls.commands.filter((call) => call.tabId === 4).map((call) => call.method);
    assert.ok(methods.indexOf("Page.enable") < methods.indexOf("Page.handleJavaScriptDialog"), methods.join(","));
  } finally { await h.restore(); }
});

test("closeTab on a tab another extension's frame keeps unattachable closes it as before, without reloading", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN] });
  try {
    h.page(5);
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 5 }), {});
    assert.deepEqual(h.calls.removed, [5]);
    assert.deepEqual(h.calls.reload, []);
  } finally { await h.restore(); }
});

test("closeTab without a beforeunload handler answers no dialog", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 3 }), {});
    assert.deepEqual(h.calls.removed, [3]);
    assert.equal(h.answers(3).length, 0);
  } finally { await h.restore(); }
});

test("the agent's Page.navigate past a beforeunload prompt completes", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "https://bank.example/next" } }),
      { frameId: "F", loaderId: "L2" });
    assert.deepEqual(h.answers(3).map((call) => call.params), [{ accept: true }]);
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 0);
    assert.deepEqual(h.leaveGuard.guardedTabs(), []);
  } finally { await h.restore(); }
});

test("the agent's Page.reload, answered before its prompt appears, still gets past the prompt", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} }), {});
    while (h.tabs.get(3).status !== "loading") await tick();
    assert.deepEqual(h.answers(3).map((call) => call.params), [{ accept: true }]);
    assert.deepEqual(h.leaveGuard.guardedTabs(), []);
  } finally { await h.restore(); }
});

test("a leave prompt with no agent close or navigation in flight is not answered and reaches the agent", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    // e.g. the user pressed reload in the browser.
    h.pageDialog(3, "beforeunload");
    await tick();
    assert.equal(h.answers(3).length, 0);
    assert.ok(h.prompts.has(3), "the prompt is still open for the user or agent to answer");
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("an alert during the agent's navigation is never answered by the extension; the agent sees and answers it", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    h.pageDialog(3, "alert", "Session expires soon");
    await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} });
    await tick();
    assert.equal(h.answers(3).length, 0);
    const [opening] = h.forwarded("Page.javascriptDialogOpening");
    assert.deepEqual([opening.frame.params.type, opening.frame.params.message], ["alert", "Session expires soon"]);
    // The original engine's passthrough lets the agent answer it.
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Page.handleJavaScriptDialog", params: { accept: true } }), {});
    assert.equal(h.prompts.has(3), false);
    assert.equal(h.forwarded("Page.javascriptDialogClosed").length, 1);
  } finally { await h.restore(); }
});

test("a prompt on another tab is never touched while the agent leaves its own tab", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    h.page(4);
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "attach", tabId: 4 });
    await h.run({ type: "cdp", tabId: 4, method: "Page.enable", params: {} });
    // Tab 3's reload guard lingers until tab 3 loads; tab 4's prompt opens meanwhile.
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Page.reload" && target.tabId === 3) {
        h.pageDialog(4, "beforeunload");
        return {};
      }
      return send(target, method, params);
    };
    await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} });
    await tick();
    assert.deepEqual(h.leaveGuard.guardedTabs(), [3]);
    assert.equal(h.answers(4).length, 0);
    assert.ok(h.prompts.has(4));
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("a lingering guard answers nothing once the session has ended", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) =>
      method === "Page.reload" ? {} : send(target, method, params); // prompt not yet shown
    await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} });
    assert.deepEqual(h.leaveGuard.guardedTabs(), [3]);
    await h.manager.stop();
    h.pageDialog(3, "beforeunload");
    await tick();
    assert.equal(h.answers(3).length, 0);
    assert.ok(h.prompts.has(3));
  } finally { await h.restore(); }
});

test("a recovery reload held by the page's leave prompt fails bounded and says why", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN, FOREIGN, FOREIGN], reloadStarts: false });
  try {
    h.page(3);
    const started = performance.now();
    await assert.rejects(h.run({ type: "attach", tabId: 3 }),
      /blocked by another extension's frame.*reload did not finish, the page may be asking to confirm leaving/u);
    assert.ok(performance.now() - started < 1_500);
    assert.deepEqual(h.calls.reload, [3]);
  } finally { await h.restore(); }
});

test("a close whose prompt cannot be answered fails bounded, surfaces the prompt and releases its debugger", async () => {
  const h = await hubHarness({ refuseAnswer: true });
  try {
    h.page(4, { beforeunload: true });
    await assert.rejects(h.run({ type: "closeTab", tabId: 4 }), /tab 4 did not close within .*confirm leaving/u);
    assert.deepEqual(h.calls.removed, []);
    assert.ok(h.prompts.has(4), "the prompt stays for the agent or user");
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
    assert.deepEqual(h.leaveGuard.guardedTabs(), []);
    // The close attached only for itself, so it lets go of the debugger again.
    assert.equal(h.calls.detach, 1);
    assert.equal(h.debuggerOwner.attachments.has(4), false);
  } finally { await h.restore(); }
});

test("a failed close keeps the agent's own earlier attachment", async () => {
  const h = await hubHarness({ refuseAnswer: true });
  try {
    h.page(4, { beforeunload: true });
    await h.run({ type: "attach", tabId: 4 });
    await assert.rejects(h.run({ type: "closeTab", tabId: 4 }), /did not close/u);
    assert.equal(h.calls.detach, 0);
    assert.equal(h.debuggerOwner.attachments.has(4), true);
  } finally { await h.restore(); }
});

test("a leave prompt that opens before the agent's navigation is dispatched is not answered", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    const send = h.chrome.debugger.sendCommand;
    let raised = false;
    h.chrome.debugger.sendCommand = async (target, method, params) => {
      // e.g. the user presses reload while the guard is still preparing.
      if (method === "Page.enable" && !raised && h.leaveGuard.guardedTabs().includes(3)) {
        raised = true;
        h.pageDialog(3, "beforeunload");
      }
      return send(target, method, params);
    };
    await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "https://bank.example/next" } });
    assert.ok(raised);
    assert.equal(h.answers(3).length, 0);
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("Page.close ends a lingering reload guard: its runBeforeUnload prompt is the caller's", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) =>
      method === "Page.reload" ? {} : send(target, method, params); // prompt not yet shown
    await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} });
    assert.deepEqual(h.leaveGuard.guardedTabs(), [3]);
    await h.run({ type: "cdp", tabId: 3, method: "Page.close", params: {} });
    assert.deepEqual(h.leaveGuard.guardedTabs(), []);
    h.pageDialog(3, "beforeunload");
    await tick();
    assert.equal(h.answers(3).length, 0);
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("a lingering guard answers nothing once the agent detached the tab", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) =>
      method === "Page.reload" ? {} : send(target, method, params);
    await h.run({ type: "cdp", tabId: 3, method: "Page.reload", params: {} });
    await h.run({ type: "detach", tabId: 3 });
    await h.run({ type: "attach", tabId: 3 }); // same session, new attachment
    h.pageDialog(3, "beforeunload");
    await tick();
    assert.equal(h.answers(3).length, 0);
    assert.ok(h.prompts.has(3));
  } finally { await h.restore(); }
});

test("a leave prompt raised during closeTab's last access check is not answered", async () => {
  const h = await hubHarness();
  try {
    h.page(4);
    await h.run({ type: "attach", tabId: 4 });
    await h.run({ type: "cdp", tabId: 4, method: "Page.enable", params: {} });
    const get = h.chrome.tabs.get;
    let raised = false;
    h.chrome.tabs.get = async (id) => {
      // e.g. the user presses reload while the close rechecks access.
      if (id === 4 && !raised && h.leaveGuard.guardedTabs().includes(4)) {
        raised = true;
        h.pageDialog(4, "beforeunload");
      }
      return get(id);
    };
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 4 }), {});
    assert.ok(raised);
    assert.equal(h.answers(4).length, 0);
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("closeTab does not wait on a Page.enable held behind a modal dialog", async () => {
  const h = await hubHarness();
  try {
    h.page(4);
    await h.run({ type: "attach", tabId: 4 });
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = (target, method, params) =>
      method === "Page.enable" ? new Promise(() => {}) : send(target, method, params);
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 4 }), {});
    assert.deepEqual(h.calls.removed, [4]);
  } finally { await h.restore(); }
});

test("a close that timed out during its last access check never removes the tab", async () => {
  const h = await hubHarness();
  try {
    h.page(4);
    await h.run({ type: "attach", tabId: 4 });
    const get = h.chrome.tabs.get;
    h.chrome.tabs.get = async (id) => {
      if (id === 4 && h.leaveGuard.guardedTabs().includes(4)) await new Promise((resolve) => setTimeout(resolve, 400));
      return get(id);
    };
    await assert.rejects(h.run({ type: "closeTab", tabId: 4 }), /did not close/u);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(h.calls.removed, []);
    assert.ok(h.tabs.has(4));
  } finally { await h.restore(); }
});

test("after an explicit Page.close, a following navigation does not answer that close's prompt", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    await h.run({ type: "cdp", tabId: 3, method: "Page.close", params: {} });
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) => {
      // The close's prompt (e.g. from an out-of-process frame) shows during the next navigation.
      if (method === "Page.navigate") h.pageDialog(3, "beforeunload");
      return send(target, method, params);
    };
    await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "https://bank.example/next" } });
    assert.equal(h.answers(3).length, 0);
    assert.equal(h.forwarded("Page.javascriptDialogOpening").length, 1);
  } finally { await h.restore(); }
});

test("a controlled about:blank navigation past a leave prompt completes and stays usable", async () => {
  const h = await hubHarness();
  const send = h.chrome.debugger.sendCommand;
  h.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url: h.tabs.get(target.tabId).url } } };
    if (method === "Page.navigate") {
      await send(target, "Page.navigate", params); // runs the fake's leave prompt
      h.chrome.debugger.onEvent.emit({ tabId: target.tabId }, "Page.frameNavigated", { frame: { id: "F", url: "about:blank", loaderId: "L" } });
      h.update(target.tabId, { url: "about:blank" });
      return { frameId: "F", loaderId: "L" };
    }
    return send(target, method, params);
  };
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "about:blank" } }),
      { frameId: "F", loaderId: "L" });
    assert.deepEqual(h.answers(3).map((call) => call.params), [{ accept: true }]);
    h.update(3, { status: "complete" });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Runtime.enable", params: {} }), { ok: "Runtime.enable" });
  } finally { await h.restore(); }
});

test("once an explicit Page.close's prompt is answered, the agent's closeTab is guarded again", async () => {
  const h = await hubHarness();
  try {
    h.page(3, { beforeunload: true });
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    await h.run({ type: "cdp", tabId: 3, method: "Page.close", params: {} });
    h.pageDialog(3, "beforeunload"); // the close's own prompt
    await tick();
    assert.equal(h.answers(3).length, 0);
    // The agent answers Stay through its dialog action, then closes the tab.
    await h.run({ type: "cdp", tabId: 3, method: "Page.handleJavaScriptDialog", params: { accept: false } });
    assert.deepEqual(await h.run({ type: "closeTab", tabId: 3 }), {});
    assert.deepEqual(h.calls.removed, [3]);
  } finally { await h.restore(); }
});

test("a closeTab that Chrome refuses keeps an earlier Page.close's prompt unanswered", async () => {
  const h = await hubHarness();
  try {
    h.page(3);
    await h.run({ type: "attach", tabId: 3 });
    await h.run({ type: "cdp", tabId: 3, method: "Page.enable", params: {} });
    await h.run({ type: "cdp", tabId: 3, method: "Page.close", params: {} });
    h.chrome.tabs.remove = async () => { throw new Error("Tabs cannot be edited right now (user may be dragging a tab)."); };
    await assert.rejects(h.run({ type: "closeTab", tabId: 3 }), /dragging/u);
    const send = h.chrome.debugger.sendCommand;
    h.chrome.debugger.sendCommand = async (target, method, params) => {
      if (method === "Page.navigate") h.pageDialog(3, "beforeunload"); // the Page.close prompt, late
      return send(target, method, params);
    };
    await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "https://bank.example/next" } });
    assert.equal(h.answers(3).length, 0);
  } finally { await h.restore(); }
});
