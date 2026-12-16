import test from "node:test";
import assert from "node:assert/strict";
import { enrollHubBrowser, parsePackagedHubConfig, readPackagedHubConfig } from "./hub-pairing.js";

const key = Buffer.alloc(32, 9).toString("base64url");
const browserId = "00000000-0000-4000-8000-000000000001";
const config = (extra = {}) => JSON.stringify({ hubOrigin: "https://hub.example", enrollmentKey: key, ...extra });

function memoryStore(record = null) {
  const calls = [];
  return { calls,
    get record() { return record; },
    async loadOrCreate() { record ??= { publicKeySpki: "spki", browserId: null, hubOrigin: null, stopped: true }; return record; },
    async saveRegistration(value) { calls.push(`save:stopped=${value.stopped}`); record = { ...record, ...value }; return record; },
    async setStopped(stopped) { calls.push(`stopped:${stopped}`); record = { ...record, stopped }; return record; },
  };
}

test("packaged config accepts exactly hubOrigin, enrollmentKey and optional label", () => {
  assert.deepEqual(parsePackagedHubConfig(config()), { hubOrigin: "https://hub.example", enrollmentKey: key, label: "Chrome" });
  assert.equal(parsePackagedHubConfig(config({ label: " Office " })).label, "Office");
  for (const bad of [config({ extra: 1 }), config({ enrollmentKey: "short" }), config({ hubOrigin: "http://hub.example" }),
    config({ label: "" }), config({ label: "a\nb" }), config({ label: "x".repeat(81) }), "{", "[]",
    `{"hubOrigin":"https://hub.example","enrollmentKey":"${key}","enrollmentKey":"${key}"}`]) {
    assert.equal(parsePackagedHubConfig(bad), null, bad.slice(0, 80));
  }
});

test("a missing packaged file is the ordinary manual-pairing case", async () => {
  assert.equal(await readPackagedHubConfig({ getURL: (p) => `chrome-extension://id/${p}`,
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); } }), null);
  assert.equal(await readPackagedHubConfig({ getURL: (p) => p, fetchImpl: async () => new Response("", { status: 404 }) }), null);
  const seen = [];
  const value = await readPackagedHubConfig({ getURL: (p) => `chrome-extension://id/${p}`,
    fetchImpl: async (url) => { seen.push(url); return new Response(config()); } });
  assert.deepEqual(seen, ["chrome-extension://id/agent-hub.json"]);
  assert.equal(value.enrollmentKey, key);
});

test("enrollment redeems with enrollmentKey (never code), stores the approved browser and unstops it", async () => {
  const store = memoryStore();
  const requests = [];
  const result = await enrollHubBrowser({ hubOrigin: "https://hub.example", enrollmentKey: key, label: "Chrome",
    store, isCurrent: () => true, fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ browserId, status: "approved", relayId: "relay-1" }), { status: 201 });
    } });
  assert.deepEqual(result, { browserId, status: "approved" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://hub.example/api/browser/pairings/redeem");
  assert.deepEqual(requests[0].body, { enrollmentKey: key, label: "Chrome", publicKeySpki: "spki" });
  assert.deepEqual(store.calls, ["save:stopped=false"]);
  assert.equal(store.record.stopped, false);
  assert.equal(store.record.browserId, browserId);
});

test("a refused key surfaces its HTTP status and stores nothing", async () => {
  const store = memoryStore();
  await assert.rejects(enrollHubBrowser({ hubOrigin: "https://hub.example", enrollmentKey: key, label: "Chrome",
    store, isCurrent: () => true, fetchImpl: async () => new Response('{"error":"invalid_pairing"}', { status: 403 }) }),
  (error) => error.status === 403);
  assert.deepEqual(store.calls, []);
});

test("pending or malformed enrollment answers are rejected; a paired installation never re-enrolls", async () => {
  for (const body of [{ browserId, status: "pending" }, { browserId, status: "approved" }, { browserId, status: "approved", relayId: 1 }]) {
    const store = memoryStore();
    await assert.rejects(enrollHubBrowser({ hubOrigin: "https://hub.example", enrollmentKey: key, label: "Chrome",
      store, isCurrent: () => true, fetchImpl: async () => new Response(JSON.stringify(body), { status: 201 }) }), /Invalid Hub enrollment/u);
    assert.deepEqual(store.calls, []);
  }
  let fetched = false;
  await assert.rejects(enrollHubBrowser({ hubOrigin: "https://hub.example", enrollmentKey: key, label: "Chrome",
    store: memoryStore({ publicKeySpki: "spki", browserId, hubOrigin: "https://hub.example" }), isCurrent: () => true,
    fetchImpl: async () => { fetched = true; } }), /already paired/u);
  assert.equal(fetched, false);
});
