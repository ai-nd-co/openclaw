import test from "node:test";
import assert from "node:assert/strict";
import { registerTabAccessEvents } from "./tab-access-events.js";

// v0.5.5: the Hub self-update refuses to reload while hasPendingRevocations(); a tab
// replacement's barrier must not open before its debugger cleanup has settled.
function harness() {
  const listeners = {};
  const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  globalThis.chrome = {
    debugger: { onEvent: event("debuggerEvent"), onDetach: event("detach") },
    tabs: { onRemoved: event("removed"), onReplaced: event("replaced"), onUpdated: event("updated") },
    tabGroups: { onUpdated: event("groupUpdated"), onRemoved: event("groupRemoved") },
  };
  const open = new Set();
  let next = 0;
  const policy = {
    mode: "all",
    beginRevocation: () => { const token = ++next; open.add(token); return token; },
    endRevocation: (token) => { open.delete(token); },
    retireTab: () => {},
    replaceTab: async () => { throw new Error("chrome.storage.session unavailable"); },
  };
  let finishDetach;
  const detaching = new Promise((resolve) => { finishDetach = resolve; });
  registerTabAccessEvents({ accessReady: Promise.resolve(), policy, attachments: new Map(), nativeDetached: () => {},
    send: () => {}, scheduleTabsSync: () => {}, detachDebugger: () => detaching, pauseTab: async () => {},
    removeTabFromOpenClawGroup: async () => {}, runAccessMutation: (task) => task(), interceptEvent: () => false });
  return { listeners, open, finishDetach };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("a tab replacement whose pause save fails keeps its revocation open until the debugger cleanup settles", async () => {
  const { listeners, open, finishDetach } = harness();
  try {
    listeners.replaced(8, 7);
    await settle();
    assert.equal(open.size, 1, "the failed save must not open the barrier while the detach is pending");
    finishDetach();
    await settle();
    assert.equal(open.size, 0, "the barrier always closes once the cleanup settles");
  } finally { delete globalThis.chrome; }
});
