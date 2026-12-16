import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { connectHubDevice } from "./hub-device-connection.js";
import { createHubInstallationIdentity } from "./hub-installation-proof.js";

const browserId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const nonce = Buffer.alloc(32, 7).toString("base64url");
const ticket = Buffer.alloc(32, 3).toString("base64url");
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

class Socket {
  static instances = [];
  handlers = new Map();
  sent = [];
  waits = new Map();
  readyState = 0;
  bufferedAmount = 0;
  protocol = "agent-hub.browser.v1";
  constructor(url, protocols) {
    this.url = url;
    assert.deepEqual(protocols, [this.protocol]);
    Socket.instances.push(this);
  }
  addEventListener(name, listener) { this.handlers.set(name, listener); }
  open() { this.readyState = 1; this.handlers.get("open")(); }
  receive(frame) { this.handlers.get("message")({ data: JSON.stringify(frame) }); }
  send(raw) {
    const frame = JSON.parse(raw);
    this.sent.push(frame);
    this.waits.get(frame.type)?.resolve(frame);
  }
  wait(type) {
    const existing = this.sent.find((frame) => frame.type === type);
    if (existing) return Promise.resolve(existing);
    const waiter = deferred();
    this.waits.set(type, waiter);
    return waiter.promise;
  }
  close(code = 1000) {
    assert.ok(code === 1000 || (code >= 3000 && code <= 4999), "WHATWG WebSocket client close code");
    this.readyState = 3; this.handlers.get("close")();
  }
}

async function fixture(overrides = {}) {
  Socket.instances = [];
  const identity = await createHubInstallationIdentity(webcrypto);
  const ready = deferred();
  const closed = deferred();
  const requests = [];
  const controller = await connectHubDevice({ hubOrigin: "https://hub.example", browserId,
    privateKey: identity.privateKey, cryptoApi: webcrypto, now: () => 1_000,
    isCurrent: () => true, cleanup: async () => {}, onReady: ready.resolve,
    onFrame: async () => {}, onClose: closed.resolve,
    setTimer: () => 1, clearTimer: () => {}, WebSocketImpl: Socket,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      const body = url.endsWith("/challenge") ? { nonce, expiresAt: 31_000 } :
        { ticket, relayUrl: "wss://relay.example/browser/hub/device", expiresAt: 31_000 };
      return new Response(JSON.stringify(body));
    }, ...overrides });
  return { controller, socket: Socket.instances[0], ready, closed, requests };
}

async function prove(socket) {
  socket.open();
  assert.equal((await socket.wait("authenticate")).ticket, ticket);
  socket.receive({ v: 1, type: "challenge", nonce, expiresAt: 31_000 });
  assert.equal(Buffer.from((await socket.wait("proof")).signature, "base64url").length, 64);
}

test("device must drain native cleanup before acknowledging readiness or emitting application frames", async () => {
  const cleaning = deferred();
  const drained = deferred();
  const f = await fixture({ cleanup: async () => { cleaning.resolve(); await drained.promise; } });
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].options.redirect, "manual");
  assert.equal(f.requests[0].options.credentials, "omit");
  assert.equal(new URL(f.socket.url).search, "");
  await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId, connectionId });
  await cleaning.promise;
  assert.throws(() => f.controller.send({ type: "event" }), /cleanup/u);
  assert.equal(f.socket.sent.some((frame) => frame.type === "device.cleaned"), false);
  drained.resolve();
  assert.deepEqual(await f.ready.promise, { browserId, connectionId });
  assert.deepEqual(await f.socket.wait("device.cleaned"), { v: 1, type: "device.cleaned", browserId, connectionId });
  f.controller.close();
});

test("socket loss during native cleanup cannot acknowledge a retired connection", async () => {
  const cleaning = deferred();
  const drained = deferred();
  const f = await fixture({ cleanup: async () => { cleaning.resolve(); await drained.promise; } });
  await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId, connectionId });
  await cleaning.promise;
  f.controller.close();
  drained.resolve();
  await f.closed.promise;
  assert.equal(f.controller.state, "closed");
  assert.equal(f.socket.sent.some((frame) => frame.type === "device.cleaned"), false);
});

test("foreign browser ready frame closes the connection", async () => {
  const f = await fixture();
  await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId: connectionId, connectionId });
  await f.closed.promise;
  assert.equal(f.controller.state, "closed");
});

test("pending registrations do not open a relay connection", async () => {
  const f = await fixture({ fetchImpl: async (url) => new Response(JSON.stringify(
    url.endsWith("/challenge") ? { nonce, expiresAt: 31_000 } : { status: "pending" },
  )) });
  assert.equal(f.controller.state, "pending");
  assert.equal(Socket.instances.length, 0);
});


test("native wire carries large commands and results while aggregate output stays bounded", async () => {
  const received = deferred();
  const f = await fixture({ onFrame: (frame) => received.resolve(frame) });
  await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId, connectionId }); await f.ready.promise;
  const text = "x".repeat(2 * 1024 * 1024);
  f.socket.receive({ v: 1, type: "command", payload: text });
  assert.equal((await received.promise).payload.length, text.length);
  f.controller.send({ type: "result", data: text });
  assert.equal(f.socket.sent.at(-1).data.length, text.length);
  f.socket.bufferedAmount = 128 * 1024 * 1024;
  assert.throws(() => f.controller.send({ type: "result", data: "small" }), /transport limits/u);
  f.controller.close();
});

test("native receive rejects aggregate queued byte overflow without allocating large strings", async () => {
  const f = await fixture(); await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId, connectionId }); await f.ready.promise;
  const original = TextEncoder.prototype.encode;
  TextEncoder.prototype.encode = function (value) {
    return value.includes('"syntheticLargeFrame"') ? { byteLength: 64 * 1024 * 1024 } : original.call(this, value);
  };
  try {
    for (let index = 0; index < 3; index++) f.socket.receive({ v: 1, type: "command", syntheticLargeFrame: index });
    await f.closed.promise;
    assert.equal(f.controller.state, "closed");
  } finally { TextEncoder.prototype.encode = original; f.controller.close(); }
});

test("device ticket tolerates bounded server clock lead without accepting expired or excessive tickets", async () => {
  for (const [expiresAt, accepted] of [[31_002, true], [36_000, true], [36_001, false], [1_000, false]]) {
    const attempt = fixture({ fetchImpl: async (url) => new Response(JSON.stringify(
      url.endsWith("/challenge") ? { nonce, expiresAt: 31_000 } :
        { ticket, relayUrl: "wss://relay.example/browser/hub/device", expiresAt },
    )) });
    if (accepted) { const f = await attempt; f.controller.close(); }
    else await assert.rejects(attempt, /Invalid Hub device ticket/u);
  }
});

test("pending result exposes a no-op close so owners can retire it uniformly", async () => {
  const f = await fixture({ fetchImpl: async (url) => new Response(JSON.stringify(
    url.endsWith("/challenge") ? { nonce, expiresAt: 31_000 } : { status: "pending" },
  )) });
  assert.equal(typeof f.controller.close, "function");
  assert.doesNotThrow(() => f.controller.close());
});

test("ready connection sends relay-accepted keepalive pongs until it closes", async () => {
  const timers = [];
  const cleared = new Set();
  const f = await fixture({ keepaliveMs: 20_000,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { cleared.add(id); } });
  await prove(f.socket);
  f.socket.receive({ v: 1, type: "ready", browserId, connectionId }); await f.ready.promise;
  const beats = () => timers.filter((timer) => timer.ms === 20_000);
  assert.equal(beats().length, 1);
  beats()[0].fn();
  // Exactly the frame the relay accepts from a device without a browserId.
  assert.deepEqual(f.socket.sent.at(-1), { v: 1, type: "pong" });
  assert.equal(beats().length, 2);
  f.controller.close();
  assert.ok(cleared.has(timers.indexOf(beats()[1]) + 1));
  const sent = f.socket.sent.length;
  beats()[1].fn();
  assert.equal(f.socket.sent.length, sent);
});
