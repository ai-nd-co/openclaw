import test from "node:test";
import assert from "node:assert/strict";
import { hubCommandId } from "./hub-command-id.js";
import { createHubSession } from "./hub-session.js";
import { createRelayCommandHandler } from "./relay-command-handler.js";
import { createRelayDebugger } from "./relay-debugger.js";

const browserId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const actor = { machineId: "a".repeat(64), agent: "test" };
const start = (epoch = 1) => ({ v: 1, type: "session.start", browserId, sessionId,
  epoch, grantVersion: 1, actor });
const command = (extra = {}) => ({ v: 1, type: "command", browserId, sessionId,
  epoch: 1, grantVersion: 1, actor, commandId: hubCommandId(sessionId, 1), deadline: 2_000,
  admissionDeadline: 2_000,
  method: "relay.command", params: { type: "cdp", seq: 1, tabId: 7, method: "Runtime.evaluate", params: {} }, ...extra });
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function harness({ access, retire } = {}) {
  let time = 1_000;
  let effects = 0;
  const sent = [];
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { debugger: { sendCommand: async () => { effects++; return { value: 42 }; } } };
  const manager = createHubSession({ browserId, send: (frame) => sent.push(frame), now: () => time,
    inventory: async () => ({ type: "hello", tabs: [] }),
    validateCommand: (frame) => frame.type === "cdp" && frame.method === "Runtime.evaluate",
    createNativeSession(options) {
      let nativeActive = true;
      const handler = createRelayCommandHandler({ ...options,
        isCurrent: () => nativeActive && options.isCurrent(),
        captureDebugger: () => () => {}, captureAccess: () => ({}),
        requireAccessibleTab: async () => { await access?.(); return { id: 7 }; },
      });
      return { dispatch: handler, retire: () => { nativeActive = false; return retire?.(); } };
    },
  });
  return { manager, sent, get effects() { return effects; }, setTime: (value) => { time = value; },
    restore: () => { globalThis.chrome = previousChrome; } };
}

test("session end cuts native admission before an awaited access check returns, and cleanup gates successor", async () => {
  const accessStarted = deferred();
  const accessDone = deferred();
  const cleanup = deferred();
  const h = harness({ access: () => { accessStarted.resolve(); return accessDone.promise; },
    retire: () => cleanup.promise });
  try {
    await h.manager.receive(start());
    const execution = h.manager.receive(command());
    await accessStarted.promise;
    const ending = h.manager.receive({ v: 1, type: "session.end", browserId, sessionId, epoch: 1 });
    const successor = h.manager.receive(start(2));
    accessDone.resolve();
    await execution;
    assert.equal(h.effects, 0);
    assert.equal(h.sent.some((frame) => frame.type === "session.cleaned"), false);
    assert.equal(h.sent.some((frame) => frame.type === "session.started" && frame.epoch === 2), false);
    cleanup.resolve();
    await Promise.all([ending, successor]);
    assert.equal(h.sent.some((frame) => frame.type === "session.started" && frame.epoch === 2), true);
    assert.equal(h.sent.some((frame) => frame.type === "result"), false);
  } finally { h.restore(); }
});

test("deadline is checked at native dispatch after awaited local access", async () => {
  const gate = deferred();
  const entered = deferred();
  const h = harness({ access: () => { entered.resolve(); return gate.promise; } });
  try {
    await h.manager.receive(start());
    const execution = h.manager.receive(command());
    await entered.promise;
    h.setTime(2_001);
    gate.resolve();
    await execution;
    assert.equal(h.effects, 0);
    assert.equal(h.sent.at(-1).error.code, "native_error");
  } finally { h.restore(); }
});

test("unknown methods and duplicate commands cannot execute; successful result is correlated", async () => {
  const h = harness();
  try {
    await h.manager.receive(start());
    await assert.rejects(h.manager.receive(command({ params: { type: "cdp", seq: 1, tabId: 7, method: "Browser.close" } })), /Invalid/u);
    assert.equal(h.effects, 0);
    await h.manager.receive(command());
    assert.equal(h.effects, 1);
    assert.deepEqual(h.sent.at(-1), { v: 1, browserId, sessionId, epoch: 1,
      type: "result", commandId: hubCommandId(sessionId, 1), result: { value: 42 } });
    await assert.rejects(h.manager.receive(command()), /Duplicate/u);
    assert.equal(h.effects, 1);
  } finally { h.restore(); }
});

test("admission can expire during execution without discarding an authorized result", async () => {
  const dispatched = deferred();
  const completion = deferred();
  const h = harness();
  globalThis.chrome.debugger.sendCommand = async () => { dispatched.resolve(); await completion.promise; return { value: "slow" }; };
  try {
    await h.manager.receive(start());
    const execution = h.manager.receive(command({ deadline: 10_000, admissionDeadline: 1_500 }));
    await dispatched.promise;
    h.setTime(3_000);
    completion.resolve();
    await execution;
    assert.deepEqual(h.sent.at(-1).result, { value: "slow" });
  } finally { h.restore(); }
});

test("expired admission prevents first native work after an awaited access check", async () => {
  const entered = deferred();
  const release = deferred();
  const h = harness({ access: () => { entered.resolve(); return release.promise; } });
  try {
    await h.manager.receive(start());
    const execution = h.manager.receive(command({ deadline: 10_000, admissionDeadline: 1_500 }));
    await entered.promise;
    h.setTime(1_600);
    release.resolve();
    await execution;
    assert.equal(h.effects, 0);
    assert.equal(h.sent.at(-1).error.code, "native_error");
  } finally { h.restore(); }
});

test("local Stop stays latched until explicit resume", async () => {
  const h = harness();
  try {
    await h.manager.receive(start());
    await h.manager.stop();
    await assert.rejects(h.manager.receive(start(2)), /cannot start/u);
    assert.equal(h.manager.actor, null);
    h.manager.resume();
    await h.manager.receive(start(2));
    assert.deepEqual(h.manager.actor, actor);
  } finally { h.restore(); }
});

test("existing local dispatcher still works without a Hub authority callback", async () => {
  const previous = globalThis.chrome;
  const replies = [];
  globalThis.chrome = { debugger: { sendCommand: async () => ({ value: "local" }) } };
  try {
    const handler = createRelayCommandHandler({ isCurrent: () => true,
      send: (frame) => replies.push(frame), captureAccess: () => ({}),
      captureDebugger: () => () => {}, requireAccessibleTab: async () => ({ id: 7 }) });
    await handler({ type: "cdp", seq: 1, tabId: 7, method: "Runtime.evaluate", params: {} });
    assert.deepEqual(replies, [{ type: "result", seq: 1, result: { value: "local" } }]);
  } finally { globalThis.chrome = previous; }
});

test("debugger acquisition checks admission after asynchronous permission work", async () => {
  const previous = globalThis.chrome;
  const reached = deferred();
  const release = deferred();
  let attaches = 0;
  let allowed = true;
  globalThis.chrome = { debugger: {
    attach: async () => { attaches++; }, sendCommand: async () => ({ targetInfo: { targetId: "target" } }),
    detach: async () => {},
  } };
  const debuggerOwner = createRelayDebugger({ policy: { capture: () => ({}), epochIsCurrent: () => true,
    requireTab: async () => ({ id: 7 }), retireTabDocument: () => {} },
    requireAutomationAllowed: async () => { reached.resolve(); await release.promise; } }).createOwner(() => true);
  try {
    const acquisition = debuggerOwner.attach(7, () => {}, undefined, () => {
      if (!allowed) throw new Error("admission expired");
    });
    const rejected = assert.rejects(acquisition, /admission expired/u);
    await reached.promise;
    allowed = false;
    release.resolve();
    await rejected;
    assert.equal(attaches, 0);
  } finally { await debuggerOwner.retire(); globalThis.chrome = previous; }
});

test("native session preserves large original command and result frames", async () => {
  const sent = [];
  const large = "x".repeat(2 * 1024 * 1024);
  const manager = createHubSession({ browserId, send: (frame) => sent.push(frame), now: () => 1000,
    validateCommand: () => true, inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession(hooks) {
      return { retire: async () => {}, async dispatch(frame) {
        assert.equal(frame.params.data.length, large.length);
        hooks.send({ type: "result", seq: frame.seq, result: { data: large } });
      } };
    },
  });
  await manager.receive(start());
  await manager.receive(command({ params: { type: "cdp", tabId: 7, seq: 1, method: "Runtime.callFunctionOn", params: { data: large } } }));
  assert.equal(sent.at(-1).result.data.length, large.length);
  assert.equal(sent.at(-1).commandId, hubCommandId(sessionId, 1));
  await manager.disconnect();
});

test("native pending byte capacity remains charged until result and drains once on completion or retirement", async () => {
  const sent = []; const dispatched = []; let native;
  const manager = createHubSession({ browserId, send: (frame) => sent.push(frame), now: () => 1000,
    validateCommand: () => true, inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession(hooks) { native = hooks; return { retire: async () => {}, dispatch: async (frame) => { dispatched.push(frame.seq); } }; },
  });
  const original = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function (value) {
    return value.includes('"method":"Synthetic.large"') ? { byteLength: 64 * 1024 * 1024 } : original.call(this, value);
  };
  const large = (seq, epoch = 1) => command({ epoch, commandId: hubCommandId(sessionId, seq),
    params: { type: "cdp", tabId: 7, seq, method: "Synthetic.large", params: {} } });
  try {
    await manager.receive(start());
    await manager.receive(large(1)); await manager.receive(large(2)); await manager.receive(large(3));
    assert.deepEqual(dispatched, [1, 2]); assert.equal(sent.at(-1).error.code, "browser_busy");
    native.send({ type: "result", seq: 1, result: {} });
    native.send({ type: "result", seq: 1, result: {} }); // Duplicate results cannot discharge a peer's bytes.
    await manager.receive(large(4)); await manager.receive(large(5));
    assert.deepEqual(dispatched, [1, 2, 4]); assert.equal(sent.at(-1).error.code, "browser_busy");
    await manager.disconnect(); await manager.receive(start(2));
    await manager.receive(large(1, 2)); await manager.receive(large(2, 2));
    assert.deepEqual(dispatched, [1, 2, 4, 1, 2]);
  } finally { TextEncoder.prototype.encode = original; await manager.disconnect(); }
});

test("one native session executes over 4096 commands, accepts gaps, and rejects counter replay or foreign identity", async () => {
  let native; let effects = 0;
  const manager = createHubSession({ browserId, send: () => {}, now: () => 1000,
    validateCommand: () => true, inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession(hooks) { native = hooks; return { retire: async () => {}, dispatch: async (frame) => {
      effects++; native.send({ type: "result", seq: frame.seq, result: {} });
    } }; },
  });
  const next = (counter, seq = counter) => command({ commandId: hubCommandId(sessionId, counter),
    params: { type: "attach", tabId: 7, seq } });
  try {
    await manager.receive(start());
    for (let counter = 1; counter <= 5000; counter++) await manager.receive(next(counter));
    assert.equal(effects, 5000);
    await manager.receive(next(5010)); // Queue expiry/capacity can legitimately skip IDs.
    await assert.rejects(manager.receive(next(5010, 5011)), /Duplicate|regressing/u);
    await assert.rejects(manager.receive(next(5001, 5012)), /Duplicate|regressing/u);
    await assert.rejects(manager.receive({ ...next(5011), commandId: "11111111-1111-4111-8111-000000000001" }), /identity/u);
    await assert.rejects(manager.receive({ ...next(5011), commandId: sessionId.slice(0, 24) + "000000000000" }), /counter/u);
    assert.equal(effects, 5001);
  } finally { await manager.disconnect(); }
});

test("a lagging browser clock accepts a deadline past 30 s but clamps local work to 30 s", async () => {
  // Browser clock 2 s behind the agent: a 30 s agent deadline reads as 32 s here.
  const entered = deferred();
  const release = deferred();
  const h = harness({ access: () => { entered.resolve(); return release.promise; } });
  try {
    await h.manager.receive(start());
    const execution = h.manager.receive(command({ deadline: 33_000, admissionDeadline: 33_000 }));
    await entered.promise;
    assert.equal(h.sent.some((frame) => frame.error?.code === "deadline_exceeded"), false);
    // Past the local 30 s budget (1_000 + 30_000) though before the raw agent deadline.
    h.setTime(31_000);
    release.resolve();
    await execution;
    assert.equal(h.effects, 0);
    assert.equal(h.sent.at(-1).error.code, "native_error");
  } finally { h.restore(); }
});

test("skewed deadline inside the clamp still executes", async () => {
  const h = harness();
  try {
    await h.manager.receive(start());
    await h.manager.receive(command({ deadline: 33_000, admissionDeadline: 33_000 }));
    assert.equal(h.effects, 1);
    assert.deepEqual(h.sent.at(-1).result, { value: 42 });
  } finally { h.restore(); }
});

test("deadlines beyond the skew allowance and past deadlines are still refused", async () => {
  const h = harness();
  try {
    await h.manager.receive(start());
    await h.manager.receive(command({ deadline: 61_001, admissionDeadline: 61_001 }));
    assert.equal(h.sent.at(-1).error.code, "deadline_exceeded");
    await h.manager.receive(command({ commandId: hubCommandId(sessionId, 2), deadline: 1_000, admissionDeadline: 1_000 }));
    assert.equal(h.sent.at(-1).error.code, "deadline_exceeded");
    await h.manager.receive(command({ commandId: hubCommandId(sessionId, 3), deadline: 61_000, admissionDeadline: 61_000 }));
    assert.equal(h.effects, 1);
  } finally { h.restore(); }
});
