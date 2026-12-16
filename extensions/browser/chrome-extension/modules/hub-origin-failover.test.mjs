import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { connectHubDevice } from "./hub-device-connection.js";
import { createHubInstallationIdentity } from "./hub-installation-proof.js";
import { createHubInstallationStore } from "./hub-installation-store.js";
import { createHubHttp } from "./hub-http.js";
import { connectWithHubOriginFailover, hubOriginCandidates, isWrongHubOrigin, parseHubOrigins,
  readPackagedHubOrigins } from "./hub-origin-failover.js";

const OLD = "https://hub.k8s.tele-agent.site";
const NEW = "https://hub.k8s.ai-nd.co";
const OTHER = "https://hub.elsewhere.example";
const ALIASES = [OLD, NEW];
const browserId = "00000000-0000-4000-8000-000000000001";
const nonce = Buffer.alloc(32, 7).toString("base64url");
const ticket = Buffer.alloc(32, 3).toString("base64url");
const quiet = { warn() {} };

// Minimal IndexedDB (one object store, structured values kept by reference) so the real
// installation store, including its guards, runs in Node.
function fakeIndexedDB() {
  const rows = new Map();
  const db = {
    close() {},
    transaction() {
      const tx = { oncomplete: null, onabort: null, onerror: null, aborted: false,
        abort() { tx.aborted = true; queueMicrotask(() => tx.onabort?.()); },
        objectStore: () => ({
          get(key) {
            const request = { result: undefined, onsuccess: null };
            queueMicrotask(() => {
              request.result = rows.get(key);
              request.onsuccess?.();
              if (!tx.aborted) queueMicrotask(() => tx.oncomplete?.());
            });
            return request;
          },
          put(value, key) { queueMicrotask(() => { if (!tx.aborted) rows.set(key, value); }); },
        }) };
      return tx;
    },
    createObjectStore() {},
  };
  return { rows, open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  } };
}

async function pairedStore(hubOrigin) {
  const idb = fakeIndexedDB();
  const store = createHubInstallationStore({ indexedDB: idb, cryptoApi: webcrypto });
  await store.loadOrCreate();
  await store.saveRegistration({ browserId, hubOrigin, stopped: false });
  return { store, idb };
}

// One Hub served under several names. Like agent-hub, it binds the device proof to the one
// origin it is configured with (BROWSER_CONTROL_ORIGIN) and answers a mismatch with
// 403 {"error":"device_not_authorized"} on the tickets call.
function fakeHub({ audience, publicKeySpki, unreachable = [], overrides = {} }) {
  const requests = [];
  let key;
  const fetchImpl = async (url, options) => {
    const { origin, pathname } = new URL(url);
    requests.push({ origin, route: pathname.slice(pathname.lastIndexOf("/") + 1) });
    if (unreachable.includes(origin)) throw new TypeError("Failed to fetch");
    const override = overrides[`${origin} ${requests.at(-1).route}`];
    if (override) return override();
    assert.ok(pathname.startsWith(`/api/browser/devices/${browserId}/`));
    if (pathname.endsWith("/challenge")) return new Response(JSON.stringify({ nonce, expiresAt: 31_000 }));
    const body = JSON.parse(options.body);
    key ??= await webcrypto.subtle.importKey("spki", Buffer.from(publicKeySpki, "base64url"),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const signed = new TextEncoder().encode(`agent-hub.device.v1\n${audience()}\n${browserId}\n${body.nonce}`);
    const valid = await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      Buffer.from(body.signature, "base64url"), signed);
    if (!valid) return new Response(JSON.stringify({ error: "device_not_authorized" }), { status: 403 });
    return new Response(JSON.stringify({ ticket,
      relayUrl: `wss://browser-relay.k8s.${new URL(audience()).hostname.split(".k8s.")[1]}/browser/hub/device`, expiresAt: 31_000 }));
  };
  return { fetchImpl, requests };
}

class Socket {
  static instances = [];
  constructor(url) { this.url = url; Socket.instances.push(this); }
  addEventListener() {}
  close() {}
}

async function connectFixture({ stored, audience, unreachable, overrides, aliases = ALIASES, retire } = {}) {
  const { store, idb } = await pairedStore(stored);
  if (retire) {
    await store.migrateHubOrigin({ browserId, from: retire.from, to: retire.to, aliases });
  }
  const record = await store.read();
  const hub = fakeHub({ audience: typeof audience === "function" ? audience : () => audience,
    publicKeySpki: record.publicKeySpki, unreachable, overrides });
  Socket.instances = [];
  const connected = [];
  const connect = (hubOrigin) => {
    connected.push(hubOrigin);
    return connectHubDevice({ hubOrigin, browserId: record.browserId, privateKey: record.privateKey,
      isCurrent: () => true, cleanup: async () => {}, onReady() {}, onFrame: async () => {}, onClose() {},
      fetchImpl: hub.fetchImpl, WebSocketImpl: Socket, cryptoApi: webcrypto, now: () => 1_000,
      setTimer: () => 1, clearTimer: () => {} });
  };
  const migrations = [];
  const saves = [];
  const run = async () => {
    const result = await connectWithHubOriginFailover({ record, aliases, connect, log: quiet, saved: (p) => saves.push(p),
      migrate: (from, to) => { migrations.push([from, to]); return store.migrateHubOrigin({ browserId, from, to, aliases }); } });
    await Promise.all(saves);
    return result;
  };
  return { store, idb, record, hub, connected, migrations, run };
}

test("a stored old origin keeps working while the Hub still accepts it", async () => {
  const f = await connectFixture({ stored: OLD, audience: OLD });
  const result = await f.run();
  assert.equal(result.state, "connecting");
  assert.deepEqual(f.connected, [OLD]);
  assert.deepEqual(f.migrations, []);
  assert.equal(Socket.instances[0].url, "wss://browser-relay.k8s.tele-agent.site/browser/hub/device");
  assert.equal((await f.store.read()).hubOrigin, OLD);
});

test("after the Hub flips its origin the old name is refused, the new alias is used and saved, same browserId and key", async () => {
  const f = await connectFixture({ stored: OLD, audience: NEW });
  const before = await f.store.read();
  await f.run();
  assert.deepEqual(f.connected, [OLD, NEW]);
  assert.deepEqual(f.hub.requests.map((r) => `${r.origin} ${r.route}`),
    [`${OLD} challenge`, `${OLD} tickets`, `${NEW} challenge`, `${NEW} tickets`]);
  assert.equal(Socket.instances.length, 1);
  assert.equal(Socket.instances[0].url, "wss://browser-relay.k8s.ai-nd.co/browser/hub/device");
  const after = await f.store.read();
  assert.equal(after.hubOrigin, NEW);
  assert.deepEqual(after.retiredHubOrigins, [OLD]);
  assert.equal(after.browserId, before.browserId);
  assert.equal(after.privateKey, before.privateKey);
  assert.equal(after.publicKeySpki, before.publicKeySpki);
  assert.equal(after.stopped, false);
  // The next connect goes straight to the saved origin.
  const again = await connectFixture({ stored: NEW, audience: NEW });
  await again.run();
  assert.deepEqual(again.connected, [NEW]);
});

test("a DNS/TLS failure of the old name falls over to the new alias", async () => {
  const f = await connectFixture({ stored: OLD, audience: NEW, unreachable: [OLD] });
  await f.run();
  assert.deepEqual(f.connected, [OLD, NEW]);
  assert.equal((await f.store.read()).hubOrigin, NEW);
});

test("an origin outside the packaged list is never tried", async () => {
  // Stored origin not among the aliases (manual pairing with another Hub): no alternative.
  const outside = await connectFixture({ stored: OTHER, audience: NEW, unreachable: [OTHER] });
  await assert.rejects(outside.run(), TypeError);
  assert.deepEqual(outside.connected, [OTHER]);
  assert.deepEqual([...new Set(outside.hub.requests.map((r) => r.origin))], [OTHER]);
  assert.equal((await outside.store.read()).hubOrigin, OTHER);
  // Only listed aliases are candidates, and the store refuses any other target.
  assert.deepEqual(hubOriginCandidates({ hubOrigin: OLD }, ALIASES), [OLD, NEW]);
  const { store } = await pairedStore(OLD);
  await assert.rejects(store.migrateHubOrigin({ browserId, from: OLD, to: OTHER, aliases: ALIASES }), /packaged aliases/u);
  await assert.rejects(store.migrateHubOrigin({ browserId: "00000000-0000-4000-8000-000000000009", from: OLD, to: NEW, aliases: ALIASES }), /changed/u);
  await assert.rejects(store.migrateHubOrigin({ browserId, from: NEW, to: OLD, aliases: ALIASES }), /changed/u);
  assert.equal((await store.read()).hubOrigin, OLD);
  // The retirement list is append-only: the store refuses to move back to a name it left.
  const three = [OLD, NEW, OTHER];
  await store.migrateHubOrigin({ browserId, from: OLD, to: NEW, aliases: three });
  await store.migrateHubOrigin({ browserId, from: NEW, to: OTHER, aliases: three });
  await assert.rejects(store.migrateHubOrigin({ browserId, from: OTHER, to: OLD, aliases: three }), /retired/u);
  assert.deepEqual((await store.read()).retiredHubOrigins, [OLD, NEW]);
  assert.deepEqual(hubOriginCandidates(await store.read(), three), [OTHER]);
  // saveRegistration keeps refusing to change the origin of an existing pairing.
  await assert.rejects(Promise.resolve().then(() => store.saveRegistration({ browserId, hubOrigin: NEW })), /Disconnect/u);
});

test("no ping-pong: each alias at most once per attempt, and a retired origin is never tried again", async () => {
  // Both names fail: one try each, then the attempt fails (the caller backs off).
  const both = await connectFixture({ stored: OLD, audience: NEW, unreachable: [OLD, NEW] });
  await assert.rejects(both.run(), TypeError);
  assert.deepEqual(both.connected, [OLD, NEW]);
  assert.equal((await both.store.read()).hubOrigin, OLD);
  // Moved to the new name; the new name now fails: the old one is not tried again.
  const moved = await connectFixture({ stored: OLD, audience: OLD, unreachable: [NEW], retire: { from: OLD, to: NEW } });
  assert.deepEqual(hubOriginCandidates(moved.record, ALIASES), [NEW]);
  await assert.rejects(moved.run(), TypeError);
  assert.deepEqual(moved.connected, [NEW]);
  assert.equal((await moved.store.read()).hubOrigin, NEW);
  // The Hub still on the old origin: the new alias is refused too and nothing is saved.
  const early = await connectFixture({ stored: OLD, audience: () => "https://hub.k8s.unrelated.example", unreachable: [] });
  await assert.rejects(early.run(), (error) => error.status === 403);
  assert.deepEqual(early.connected, [OLD, NEW]);
  assert.deepEqual(early.migrations, []);
});

test("rate limits, server errors and revocation at the challenge do not fail over", async () => {
  for (const [status, body] of [[429, { error: "proof_rate_limited" }], [503, { error: "browser_unavailable" }],
    [403, { error: "device_not_authorized" }]]) {
    const f = await connectFixture({ stored: OLD, audience: NEW,
      overrides: { [`${OLD} challenge`]: () => new Response(JSON.stringify(body), { status }) } });
    await assert.rejects(f.run(), (error) => error.status === status);
    assert.deepEqual(f.connected, [OLD], `HTTP ${status}`);
  }
  // Any other HTTP answer, even a 404 from a name with no device route, stays with the stored origin.
  const parked = await connectFixture({ stored: OLD, audience: NEW,
    overrides: { [`${OLD} challenge`]: () => new Response("<html>parked</html>", { status: 404 }) } });
  await assert.rejects(parked.run(), (error) => error.status === 404);
  assert.deepEqual(parked.connected, [OLD]);
  // Another 403 code on tickets (e.g. a future revocation code) is fatal too.
  const revoked = await connectFixture({ stored: OLD, audience: NEW,
    overrides: { [`${OLD} tickets`]: () => new Response('{"error":"browser_revoked"}', { status: 403 }) } });
  await assert.rejects(revoked.run(), (error) => error.status === 403 && error.hubError === "browser_revoked");
  assert.deepEqual(revoked.connected, [OLD]);
  // A 403 on tickets without agent-hub's code is not treated as an audience mismatch.
  const other = await connectFixture({ stored: OLD, audience: NEW,
    overrides: { [`${OLD} tickets`]: () => new Response("forbidden", { status: 403 }) } });
  await assert.rejects(other.run(), (error) => error.status === 403);
  assert.deepEqual(other.connected, [OLD]);
});

test("a failed origin rewrite keeps the connection and logs without secrets", async () => {
  const lines = [];
  const saves = [];
  const result = await connectWithHubOriginFailover({ record: { hubOrigin: OLD }, aliases: ALIASES,
    log: { warn: (line) => lines.push(line) }, saved: (p) => saves.push(p),
    connect: async (origin) => {
      if (origin === OLD) throw Object.assign(new Error("x"), { status: 403, hubRoute: "tickets", hubError: "device_not_authorized" });
      return { state: "connecting" };
    },
    migrate: async () => { throw new Error("storage failed"); } });
  assert.equal(result.state, "connecting");
  await Promise.all(saves);
  assert.deepEqual(lines, [`Agent Hub Browser: ${OLD} HTTP 403 device_not_authorized; trying ${NEW}`,
    `Agent Hub Browser: connected at ${NEW} but could not save it; the next connect retries`]);
  // A retired attempt does not fail over.
  let calls = 0;
  await assert.rejects(connectWithHubOriginFailover({ record: { hubOrigin: OLD }, aliases: ALIASES, log: quiet,
    isCurrent: () => false, migrate: async () => {},
    connect: async () => { calls++; throw Object.assign(new TypeError("Failed to fetch"), { hubTransport: true }); } }));
  assert.equal(calls, 1);
});

test("hub-http tags transport failures and refused requests with the route and agent-hub's code", async () => {
  const post = (fetchImpl) => createHubHttp({ origin: OLD, isCurrent: () => true, fetchImpl });
  await assert.rejects(post(async () => { throw new TypeError("Failed to fetch"); })("/api/browser/devices/x/challenge", {}),
    (error) => error.hubTransport === true && error.hubRoute === "challenge" && isWrongHubOrigin(error));
  await assert.rejects(post(async () => new Response('{"error":"device_not_authorized"}', { status: 403 }))("/api/browser/devices/x/tickets", {}),
    (error) => error.status === 403 && error.hubError === "device_not_authorized" && isWrongHubOrigin(error));
  await assert.rejects(post(async () => new Response("x".repeat(5000), { status: 403 }))("/api/browser/devices/x/tickets", {}),
    (error) => error.status === 403 && error.hubError === undefined && !isWrongHubOrigin(error));
  // A redirect is an HTTP answer, never followed and never a transport failure.
  await assert.rejects(post(async (url, init) => { assert.equal(init.redirect, "manual"); return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }); })("/api/browser/devices/x/challenge", {}),
    (error) => error.status === 302 && error.hubTransport === undefined && !isWrongHubOrigin(error));
  await assert.rejects(post(async () => ({ ok: false, status: 0, type: "opaqueredirect", body: null }))("/api/browser/devices/x/challenge", {}),
    (error) => error.status === 0 && !isWrongHubOrigin(error));
  // A 1 KiB cap on raw bytes, multi-byte text included.
  await assert.rejects(post(async () => new Response(`{"error":"device_not_authorized","pad":"${"é".repeat(600)}"}`, { status: 403 }))("/api/browser/devices/x/tickets", {}),
    (error) => error.status === 403 && error.hubError === undefined);
  // Only the tickets refusal is read; a refused redeem or challenge keeps its status-only error.
  await assert.rejects(post(async () => new Response('{"error":"invalid_pairing"}', { status: 403 }))("/api/browser/pairings/redeem", {}),
    (error) => error.status === 403 && error.hubError === undefined);
  await assert.rejects(post(async () => new Response('{"error":"device_not_authorized"}', { status: 403 }))("/api/browser/devices/x/challenge", {}),
    (error) => error.status === 403 && error.hubError === undefined && !isWrongHubOrigin(error));
  // Mocks without a body still produce the status-only error the enrollment hold relies on.
  await assert.rejects(post(async () => ({ ok: false, status: 401 }))("/api/browser/pairings/redeem", {}),
    (error) => error.status === 401 && error.hubRoute === "redeem" && !isWrongHubOrigin(error));
});

test("the packaged alias file is strict", async () => {
  assert.deepEqual(parseHubOrigins(JSON.stringify({ hubOrigins: ALIASES, relayOrigins: [] })), { hubOrigins: ALIASES, relayOrigins: [] });
  // A build without aliases ships empty lists: no failover.
  assert.deepEqual(parseHubOrigins(JSON.stringify({ hubOrigins: [], relayOrigins: [] })), { hubOrigins: [], relayOrigins: [] });
  assert.deepEqual(hubOriginCandidates({ hubOrigin: OLD }, []), [OLD]);
  for (const bad of [{ hubOrigins: [], relayOrigins: [NEW] }, { hubOrigins: [OLD, OLD], relayOrigins: [] },
    { hubOrigins: ["http://hub.example"], relayOrigins: [] }, { hubOrigins: [`${OLD}/`], relayOrigins: [] },
    { hubOrigins: ALIASES }, { hubOrigins: ALIASES, relayOrigins: [], extra: 1 },
    { hubOrigins: [OLD, NEW, OTHER, "https://a.example"], relayOrigins: [] },
    { hubOrigins: ["https://*.example.com"], relayOrigins: [] }, { hubOrigins: [OLD], relayOrigins: ["https://*.ai-nd.co"] }]) {
    assert.equal(parseHubOrigins(JSON.stringify(bad)), null, JSON.stringify(bad));
  }
  assert.equal(await readPackagedHubOrigins({ getURL: (p) => p, fetchImpl: async () => ({ ok: false, status: 404 }) }), null);
  assert.equal(await readPackagedHubOrigins({ getURL: (p) => p, fetchImpl: async () => { throw new TypeError("x"); } }), null);
  assert.deepEqual((await readPackagedHubOrigins({ getURL: (p) => p,
    fetchImpl: async () => new Response(JSON.stringify({ hubOrigins: ALIASES, relayOrigins: [] })) })).hubOrigins, ALIASES);
});
