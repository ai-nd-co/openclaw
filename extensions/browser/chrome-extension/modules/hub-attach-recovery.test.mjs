import test from "node:test";
import assert from "node:assert/strict";
import { hubCommandId } from "./hub-command-id.js";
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

/** Synthetic Chrome: tabs, reload lifecycle, and a debugger whose attach can be scripted to fail. */
function fakeChrome({ attachErrors = [], reloadCompletes = true, onAttach = () => {}, onGroup = () => {} } = {}) {
  const tabs = new Map();
  const calls = { attach: 0, attachedAt: [], reload: [], removed: [] };
  let nextId = 10;
  const snapshot = (id) => ({ ...tabs.get(id) });
  const onUpdated = event();
  const update = (id, change) => {
    Object.assign(tabs.get(id), change);
    onUpdated.emit(id, change, snapshot(id));
  };
  const chrome = {
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return snapshot(id);
      },
      query: async () => [...tabs.keys()].map(snapshot),
      create: async ({ url }) => {
        const id = nextId++;
        tabs.set(id, { id, windowId: 1, groupId: -1, url, status: "complete", incognito: false });
        return snapshot(id);
      },
      reload: async (id) => {
        calls.reload.push(id);
        update(id, { status: "loading" });
        if (reloadCompletes) setTimeout(() => tabs.has(id) && update(id, { status: "complete" }), 5);
      },
      remove: async (id) => { calls.removed.push(id); tabs.delete(id); },
      group: async ({ tabIds }) => {
        onGroup();
        for (const id of tabIds) update(id, { groupId: 5 });
        return 5;
      },
      update: async () => ({}),
      ungroup: async () => {},
      onUpdated,
      onRemoved: event(),
      onReplaced: event(),
    },
    tabGroups: { query: async () => [], update: async () => ({}), get: async () => ({ id: 5, title: "Agent Hub" }),
      onUpdated: event(), onRemoved: event() },
    windows: { update: async () => ({}) },
    debugger: {
      attach: async ({ tabId }) => {
        calls.attach++;
        calls.attachedAt.push(Date.now());
        // The blocking frame stays until the reloaded document has finished
        // loading, so a retry that races the load fails again.
        if (tabs.get(tabId)?.status !== "complete") throw new Error(FOREIGN);
        const message = attachErrors.shift();
        onAttach(calls.attach, tabId);
        if (message) throw new Error(message);
      },
      detach: async () => {},
      getTargets: async () => [],
      sendCommand: async (target, method) =>
        method === "Target.getTargetInfo" ? { targetInfo: { targetId: `target-${target.tabId}` } } : { ok: method },
      onEvent: event(),
      onDetach: event(),
    },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    extension: { isAllowedFileSchemeAccess: async () => false, isAllowedIncognitoAccess: async () => false },
  };
  return { chrome, tabs, calls, update };
}

/** The Hub-mode composition from hub-background.js, without the socket. */
async function hubHarness(options) {
  const fake = fakeChrome(options);
  const previous = globalThis.chrome;
  globalThis.chrome = fake.chrome;
  const policy = createTabAccessPolicy({ groupTitle: "Agent Hub", allowIncognito: true, getGroupColor: async () => "blue" });
  const accessReady = policy.initialize("all", false);
  const debuggerOwner = createRelayDebugger({ policy, requireAutomationAllowed: async () => {},
    reloadRecovery: { completeTimeoutMs: 500, retryDelayMs: 30, pollMs: 1 } });
  registerTabAccessEvents({ accessReady, policy, attachments: debuggerOwner.attachments,
    nativeDetached: debuggerOwner.nativeDetached, send: () => {}, scheduleTabsSync: () => {},
    detachDebugger: debuggerOwner.detach, pauseTab: async () => {}, removeTabFromOpenClawGroup: async () => {},
    runAccessMutation: (operation) => operation() });
  await accessReady;
  policy.setEnabled(true);
  const sent = [];
  let time = 1_000;
  const manager = createHubSession({ browserId, send: (frame) => sent.push(frame), now: () => time,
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
  const run = async (params) => {
    const commandId = hubCommandId(sessionId, ++counter);
    await manager.receive({ v: 1, type: "command", browserId, sessionId, epoch: 1, grantVersion: 1, actor,
      commandId, deadline: 20_000, admissionDeadline: 20_000,
      method: "relay.command", params: { seq: counter, ...params } });
    const reply = sent.find((frame) => frame.type === "result" && frame.commandId === commandId);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  return { ...fake, policy, debuggerOwner, run, setTime: (value) => { time = value; },
    restore: async () => { await manager.stop(); globalThis.chrome = previous; } };
}

test("a created about:blank tab stays usable after createTab's command has answered", async () => {
  const h = await hubHarness();
  try {
    const created = await h.run({ type: "createTab", url: "about:blank" });
    assert.equal(created.targetId, `target-${created.tabId}`);
    // The createTab reply retires that command's deadline authority. The tab it
    // handed off belongs to the session, so the next command must not see "revoked".
    assert.deepEqual(await h.run({ type: "cdp", tabId: created.tabId, method: "Page.enable", params: {} }),
      { ok: "Page.enable" });
  } finally { await h.restore(); }
});

test("attach reloads once when another extension's frame blocks it, then succeeds", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN] });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    const attached = await h.run({ type: "attach", tabId: 3 });
    assert.equal(attached.targetId, "target-3");
    assert.deepEqual(h.calls.reload, [3]);
    assert.equal(h.calls.attach, 2);
    // The reload's document change was re-admitted, not left as a stale epoch.
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Runtime.enable", params: {} }), { ok: "Runtime.enable" });
  } finally { await h.restore(); }
});

test("attach retries once more after the reload, then reports the blocking frame", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN, FOREIGN, FOREIGN, FOREIGN] });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await assert.rejects(h.run({ type: "attach", tabId: 3 }), /blocked by another extension's frame.*reload did not clear it/u);
    assert.deepEqual(h.calls.reload, [3]);
    assert.equal(h.calls.attach, 3);
    assert.equal(h.debuggerOwner.attachments.has(3), false);
  } finally { await h.restore(); }
});

test("a second retry after the reload can still succeed", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN, FOREIGN] });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    assert.equal((await h.run({ type: "attach", tabId: 3 })).targetId, "target-3");
    assert.deepEqual(h.calls.reload, [3]);
    assert.equal(h.calls.attach, 3);
    assert.ok(h.calls.attachedAt[2] - h.calls.attachedAt[1] >= 25, "second retry waits for the retry delay");
  } finally { await h.restore(); }
});

test("other attach errors never reload the tab", async () => {
  const h = await hubHarness({ attachErrors: ["Another debugger is already attached to the tab with id: 3."] });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await assert.rejects(h.run({ type: "attach", tabId: 3 }), /Another debugger is already attached/u);
    assert.deepEqual(h.calls.reload, []);
    assert.equal(h.calls.attach, 1);
  } finally { await h.restore(); }
});

test("a tab revoked during the reload is not re-admitted", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN], reloadCompletes: false });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    const attaching = h.run({ type: "attach", tabId: 3 });
    while (h.calls.reload.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    h.policy.invalidateTab(3);
    h.update(3, { status: "complete" });
    await assert.rejects(attaching, /tab 3 access was revoked|Debugger attachment retired/u);
    assert.equal(h.calls.attach, 1);
  } finally { await h.restore(); }
});

test("createTab reloads once when the new tab's page carries another extension's frame", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN] });
  try {
    const created = await h.run({ type: "createTab", url: "https://bank.example/login" });
    assert.equal(created.targetId, `target-${created.tabId}`);
    assert.deepEqual(h.calls.reload, [created.tabId]);
    assert.deepEqual(h.calls.removed, []);
    assert.deepEqual(await h.run({ type: "cdp", tabId: created.tabId, method: "Runtime.enable", params: {} }), { ok: "Runtime.enable" });
  } finally { await h.restore(); }
});

test("a controlled about:blank navigation stays usable after its command has answered", async () => {
  const h = await hubHarness();
  const send = h.chrome.debugger.sendCommand;
  h.chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url: h.tabs.get(target.tabId).url } } };
    if (method === "Page.navigate") {
      h.chrome.debugger.onEvent.emit({ tabId: target.tabId }, "Page.frameNavigated", { frame: { id: "F", url: "about:blank", loaderId: "L" } });
      h.update(target.tabId, { url: "about:blank" });
      return { frameId: "F", loaderId: "L" };
    }
    return send(target, method, params);
  };
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await h.run({ type: "attach", tabId: 3 });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Page.navigate", params: { url: "about:blank" } }),
      { frameId: "F", loaderId: "L" });
    h.update(3, { status: "complete" });
    assert.deepEqual(await h.run({ type: "cdp", tabId: 3, method: "Runtime.enable", params: {} }), { ok: "Runtime.enable" });
  } finally { await h.restore(); }
});

test("a near match of the foreign-frame error never reloads", async () => {
  const h = await hubHarness({ attachErrors: [`Debugger: ${FOREIGN} (wrapped)`] });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await assert.rejects(h.run({ type: "attach", tabId: 3 }), /wrapped/u);
    assert.deepEqual(h.calls.reload, []);
  } finally { await h.restore(); }
});

test("a navigation during the retry delay revokes the acquisition instead of following it", async () => {
  let h;
  h = await hubHarness({ attachErrors: [FOREIGN, FOREIGN],
    onAttach: (count, tabId) => { if (count === 2) h.update(tabId, { url: "https://other.example/", status: "loading" }); } });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await assert.rejects(h.run({ type: "attach", tabId: 3 }), /tab 3 access was revoked|Debugger attachment retired/u);
    assert.equal(h.calls.attach, 2);
    assert.deepEqual(h.calls.reload, [3]);
  } finally { await h.restore(); }
});

test("a successor acquisition joins an in-flight reload instead of reloading again", async () => {
  const h = await hubHarness({ attachErrors: [FOREIGN], reloadCompletes: false });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    const first = h.run({ type: "attach", tabId: 3 });
    while (h.calls.reload.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await h.run({ type: "detach", tabId: 3 });
    await assert.rejects(first, /Debugger attachment retired/u);
    const successor = h.run({ type: "attach", tabId: 3 });
    // The successor's attach is refused while the tab is still loading.
    while (h.calls.attach < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    h.update(3, { status: "complete" });
    assert.equal((await successor).targetId, "target-3");
    assert.deepEqual(h.calls.reload, [3]);
    assert.equal(h.calls.attach, 3);
  } finally { await h.restore(); }
});

test("a createTab about:blank whose command expires before handoff is rolled back, not handed off", async () => {
  let h;
  h = await hubHarness({ onAttach: () => h.setTime(25_000) });
  try {
    await assert.rejects(h.run({ type: "createTab", url: "about:blank" }), /access was revoked|relay connection was replaced/u);
    assert.deepEqual(h.calls.removed, [10]);
    assert.equal(h.calls.attach, 1);
  } finally { await h.restore(); }
});

test("a live tab change that overtakes its event stops the reload itself", async () => {
  let h;
  // Chrome's snapshot already shows the change; the onUpdated event has not arrived,
  // so only the live revalidation before the reload can see it.
  h = await hubHarness({ attachErrors: [FOREIGN], onAttach: (count, tabId) => { h.tabs.get(tabId).discarded = true; } });
  try {
    h.tabs.set(3, { id: 3, windowId: 1, groupId: -1, url: "https://bank.example/login", status: "complete", incognito: false });
    await assert.rejects(h.run({ type: "attach", tabId: 3 }), /tab 3 is discarded/u);
    assert.deepEqual(h.calls.reload, []);
  } finally { await h.restore(); }
});
