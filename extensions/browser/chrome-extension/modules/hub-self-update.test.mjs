import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { compareExtensionVersions, createHubSelfUpdater, HUB_PACKAGE_INDEX, HUB_SELF_UPDATE_KEY,
  HUB_SELF_UPDATE_LAST_KEY, parseHubPackageIndex } from "./hub-self-update.js";
import { createSerialQueue } from "./serial-queue.js";
import { createHubSession } from "./hub-session.js";
import { hubCommandId } from "./hub-command-id.js";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const manifest = (version, extra = {}) => JSON.stringify({ manifest_version: 3, name: "Agent Hub Browser", version,
  background: { service_worker: "hub-background.js", type: "module" }, options_ui: { page: "hub-settings.html" }, ...extra });

/** An unpacked folder as Chrome serves it: every fetch reads the current "disk". */
function folder(version, { extra = {} } = {}) {
  const disk = new Map([
    ["manifest.json", manifest(version)],
    ["hub-background.js", `// ${version}\nimport "./modules/a.js";\n`],
    ["modules/a.js", `export const a = "${version}";\n`],
    ["hub-settings.html", "<!doctype html>"],
    ["agent-hub.json", '{"hubOrigin":"https://hub.example","enrollmentKey":"never-listed"}'],
    ...Object.entries(extra),
  ]);
  const index = (forVersion = version) => {
    const files = {};
    for (const [name, text] of disk) if (name !== "agent-hub.json" && name !== HUB_PACKAGE_INDEX) files[name] = sha(text);
    disk.set(HUB_PACKAGE_INDEX, JSON.stringify({ version: forVersion, files }));
  };
  index();
  return { disk, index };
}

function fakeChrome({ running = "0.5.3", disk, storage = new Map() } = {}) {
  const calls = { reload: 0, fetched: [], storageSet: [] };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: running }),
      getURL: (name) => `chrome-extension://ext/${name}`,
      reload: () => { calls.reload++; },
    },
    storage: { local: {
      get: async (key) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
      set: async (value) => { calls.storageSet.push(Object.keys(value)); for (const [k, v] of Object.entries(value)) storage.set(k, v); },
      remove: async (key) => { storage.delete(key); },
    } },
  };
  const fetchImpl = async (url, init) => {
    assert.equal(init?.cache, "no-store");
    const name = url.replace("chrome-extension://ext/", "");
    calls.fetched.push(name);
    if (!disk.has(name)) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const bytes = new TextEncoder().encode(disk.get(name));
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
  return { chrome, calls, storage, fetchImpl };
}

function clock() {
  let at = 1_000_000;
  return { now: () => at, advance: (ms) => { at += ms; }, sleep: async (ms) => { at += ms; await Promise.resolve(); } };
}

function updater(fake, time, options = {}) {
  const logs = [];
  const log = { info: (line) => logs.push(["info", line]), warn: (line) => logs.push(["warn", line]) };
  const instance = createHubSelfUpdater({ chromeApi: fake.chrome, fetchImpl: fake.fetchImpl, cryptoApi: webcrypto,
    now: time.now, monotonic: time.now, sleep: time.sleep, log, userAgent: "Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36", ...options });
  return { ...instance, logs };
}

test("versions compare numerically and invalid versions never compare", () => {
  assert.equal(compareExtensionVersions("0.5.10", "0.5.9"), 1);
  assert.equal(compareExtensionVersions("0.5.3", "0.5.3.0"), 0);
  assert.equal(compareExtensionVersions("0.5.2", "0.5.3"), -1);
  assert.ok(Number.isNaN(compareExtensionVersions("0.5.x", "0.5.3")));
  assert.ok(Number.isNaN(compareExtensionVersions("0.05.3", "0.5.3")));
  assert.ok(Number.isNaN(compareExtensionVersions(undefined, "0.5.3")));
  assert.ok(Number.isNaN(compareExtensionVersions("0.65536", "0.5.3")));
  assert.ok(Number.isNaN(compareExtensionVersions("1.2.3.4.5", "0.5.3")));
  assert.ok(Number.isNaN(compareExtensionVersions("0.0.0", "0.5.3")));
});

test("the package index rejects traversal, the enrollment file and missing manifest", () => {
  const ok = { version: "1.0", files: { "manifest.json": "a".repeat(64) } };
  assert.ok(parseHubPackageIndex(JSON.stringify(ok)));
  for (const name of ["../x.js", "/abs.js", "modules/../x.js", "agent-hub.json", "AGENT-HUB.JSON", "agent-hub.json.", HUB_PACKAGE_INDEX, "a\\b.js"]) {
    assert.equal(parseHubPackageIndex(JSON.stringify({ ...ok, files: { ...ok.files, [name]: "a".repeat(64) } })), null, name);
  }
  assert.equal(parseHubPackageIndex(JSON.stringify({ version: "1.0", files: { "x.js": "a".repeat(64) } })), null);
  assert.equal(parseHubPackageIndex(JSON.stringify({ ...ok, extra: 1 })), null);
  assert.equal(parseHubPackageIndex(JSON.stringify({ ...ok, version: 1 })), null);
});

test("a complete newer folder reloads once, records the target, and never loops for it", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  const first = updater(fake, time);
  assert.equal(await first.check({ force: true }), "reloading");
  assert.equal(fake.calls.reload, 1);
  const { by, ...guard } = fake.storage.get(HUB_SELF_UPDATE_KEY);
  assert.deepEqual(guard, { reloadedFor: "0.5.4", from: "0.5.3", at: time.now() });
  assert.match(by, /^[0-9a-f-]{36}$/u);
  // If this worker survives its reload() call, it does not call it again for the same target.
  time.advance(10 * 60_000);
  assert.equal(await first.check(), "already-reloaded");
  assert.equal(fake.calls.reload, 1);
  assert.ok(!fake.calls.fetched.includes("agent-hub.json"), "the enrollment file is never read by the updater");
  assert.ok(first.logs.some(([, line]) => /reloading 0\.5\.3 -> 0\.5\.4/u.test(line)));
  // Chrome came back still on 0.5.3 (the reload did not take): a fresh worker must not reload again.
  time.advance(50);
  const second = updater(fake, time);
  for (let i = 0; i < 3; i++) {
    time.advance(10 * 60_000);
    assert.equal(await second.check(), "already-reloaded");
  }
  assert.equal(fake.calls.reload, 1);
  assert.equal(second.logs.filter(([level]) => level === "warn").length, 1);
  // A later, different version may reload again.
  const next = folder("0.5.5");
  for (const [name, text] of next.disk) disk.set(name, text);
  time.advance(10 * 60_000);
  assert.equal(await second.check(), "reloading");
  assert.equal(fake.calls.reload, 2);
});

test("after the reload the new worker sees its own version as current and does nothing", async () => {
  const { disk } = folder("0.5.4");
  const storage = new Map([[HUB_SELF_UPDATE_KEY, { reloadedFor: "0.5.4", from: "0.5.3", at: 1 }]]);
  const fake = fakeChrome({ running: "0.5.4", disk, storage });
  assert.equal(await updater(fake, clock()).check({ force: true }), "current");
  assert.equal(fake.calls.reload, 0);
  assert.deepEqual(fake.calls.fetched, ["manifest.json"]);
});

test("an equal, older, unreadable or malformed folder version never reloads", async () => {
  for (const [label, mutate] of [
    ["equal", (disk) => disk.set("manifest.json", manifest("0.5.3"))],
    ["older", (disk) => disk.set("manifest.json", manifest("0.5.2"))],
    ["missing", (disk) => disk.delete("manifest.json")],
    ["truncated", (disk) => disk.set("manifest.json", manifest("0.5.9").slice(0, 20))],
    ["no version", (disk) => disk.set("manifest.json", "{}")],
    ["bad version", (disk) => disk.set("manifest.json", manifest("0.5.x"))],
  ]) {
    const { disk } = folder("0.5.4");
    mutate(disk);
    const fake = fakeChrome({ disk });
    const result = await updater(fake, clock()).check({ force: true });
    assert.ok(["current", "incomplete"].includes(result), `${label}: ${result}`);
    assert.equal(fake.calls.reload, 0, label);
    assert.equal(fake.storage.has(HUB_SELF_UPDATE_KEY), false, label);
  }
});

test("a partially copied folder (newer manifest, stale or missing files) waits and retries with backoff", async () => {
  for (const [label, mutate] of [
    ["stale module", (disk) => disk.set("modules/a.js", 'export const a = "0.5.3";\n')],
    ["missing module", (disk) => disk.delete("modules/a.js")],
    ["missing index", (disk) => disk.delete(HUB_PACKAGE_INDEX)],
    ["index for the old version", (disk, index) => index("0.5.3")],
    ["corrupt index", (disk) => disk.set(HUB_PACKAGE_INDEX, "{\"version\":")],
    ["worker not indexed", (disk) => {
      const value = JSON.parse(disk.get(HUB_PACKAGE_INDEX));
      delete value.files["hub-background.js"];
      disk.set(HUB_PACKAGE_INDEX, JSON.stringify(value));
    }],
  ]) {
    const { disk, index } = folder("0.5.4");
    mutate(disk, index);
    const fake = fakeChrome({ disk });
    const time = clock();
    const instance = updater(fake, time);
    assert.equal(await instance.check({ force: true }), "incomplete", label);
    assert.equal(fake.calls.reload, 0, label);
    assert.match(instance.logs.at(-1)[1], /not complete .* retrying in 60 s/u, label);
    // Inside the backoff nothing is fetched, even when forced (connect) or by the alarm.
    const fetched = fake.calls.fetched.length;
    time.advance(30_000);
    assert.equal(await instance.check({ force: true }), "skipped", label);
    assert.equal(fake.calls.fetched.length, fetched, label);
    // Still incomplete: the backoff doubles.
    time.advance(31_000);
    assert.equal(await instance.check(), "incomplete", label);
    assert.match(instance.logs.at(-1)[1], /retrying in 120 s/u, label);
    // The copy finishes: the next due check reloads.
    const complete = folder("0.5.4");
    disk.clear();
    for (const [name, text] of complete.disk) disk.set(name, text);
    time.advance(121_000);
    assert.equal(await instance.check(), "reloading", label);
    assert.equal(fake.calls.reload, 1, label);
  }
});

test("a reload waits for in-flight agent commands, then reloads at the first idle moment", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  let busy = 3;
  let polls = 0;
  const instance = updater(fake, time, { inFlight: () => busy, sleep: async (ms) => { time.advance(ms); polls++; if (polls === 3) busy = 0; } });
  assert.equal(await instance.check({ force: true }), "reloading");
  assert.equal(polls, 3);
  assert.equal(fake.calls.reload, 1);
  assert.match(instance.logs.at(-1)[1], /reloading 0\.5\.3 -> 0\.5\.4 from the updated folder/u);
  // The folder was verified again after the wait.
  assert.equal(fake.calls.fetched.filter((name) => name === HUB_PACKAGE_INDEX).length, 2);
});

test("a command stuck past the grace does not block the update forever, and the log says so", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  const instance = updater(fake, time, { inFlight: () => 1, graceMs: 35_000, pollMs: 1_000 });
  const started = time.now();
  assert.equal(await instance.check({ force: true }), "reloading");
  assert.ok(time.now() - started >= 35_000);
  assert.equal(fake.calls.reload, 1);
  assert.match(instance.logs.at(-1)[1], /with 1 agent command\(s\) still in flight after a 35 s grace/u);
});

test("a Stop that begins during the commit cancels the reload and leaves the version eligible", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  let stopped = false;
  const abandoned = [];
  const instance = updater(fake, time, {
    runExclusive: (operation) => operation(() => !stopped),
    prepareReload: async () => { stopped = true; return true; }, // Stop lands while the commit writes
    abandonReload: async () => { abandoned.push("carry"); } });
  assert.equal(await instance.check({ force: true }), "cancelled");
  assert.equal(fake.calls.reload, 0);
  assert.equal(fake.storage.has(HUB_SELF_UPDATE_KEY), false, "the guard write was undone");
  assert.deepEqual(abandoned, ["carry"]);
  // Not stopped any more (the user reconnected): the same version may still reload.
  stopped = false;
  const retry = updater(fake, time, { runExclusive: (operation) => operation(() => !stopped) });
  assert.equal(await retry.check({ force: true }), "reloading");
});

test("a command admitted while the commit writes postpones the reload; the guard is restored", async () => {
  const { disk } = folder("0.5.4");
  const previous = { reloadedFor: "0.5.2", from: "0.5.1", at: 1 };
  const fake = fakeChrome({ disk, storage: new Map([[HUB_SELF_UPDATE_KEY, previous]]) });
  const time = clock();
  let busy = 0;
  let prepared = 0;
  const seen = [];
  const instance = updater(fake, time, { inFlight: () => busy,
    prepareReload: async () => { if (++prepared === 1) busy = 1; return true; },
    sleep: async (ms) => { time.advance(ms); seen.push(structuredClone(fake.storage.get(HUB_SELF_UPDATE_KEY))); busy = 0; } });
  assert.equal(await instance.check({ force: true }), "reloading");
  assert.deepEqual(seen[0], previous, "the commitment was undone while the command ran");
  assert.equal(prepared, 2);
  assert.equal(fake.calls.reload, 1);
});

test("a commit this worker undid but could not roll back does not count as a reload", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  let stopped = false;
  fake.chrome.storage.local.remove = async () => { throw new Error("storage"); };
  // The Stop lands while the guard itself is written (after the carry, which is rechecked since 0.5.5).
  const set = fake.chrome.storage.local.set;
  let guardWrites = 0;
  fake.chrome.storage.local.set = async (value) => { if (HUB_SELF_UPDATE_KEY in value && ++guardWrites === 1) stopped = true; return set(value); };
  const instance = updater(fake, time, { runExclusive: (operation) => operation(() => !stopped) });
  assert.equal(await instance.check({ force: true }), "cancelled");
  assert.equal(fake.storage.get(HUB_SELF_UPDATE_KEY)?.reloadedFor, "0.5.4", "the rollback failed");
  stopped = false;
  time.advance(61_000);
  // The same worker wrote that guard itself and never reloaded: the version stays eligible.
  assert.equal(await instance.check(), "reloading");
  assert.equal(fake.calls.reload, 1);
});

test("a failed pre-reload save (the paused-tab carry) means no reload", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  assert.equal(await updater(fake, clock(), { prepareReload: async () => false }).check({ force: true }), "prepare-failed");
  assert.equal(fake.calls.reload, 0);
  assert.equal(fake.storage.has(HUB_SELF_UPDATE_KEY), false);
});

test("an unloadable manifest or missing options page in the index is incomplete", async () => {
  for (const [label, mutate] of [
    ["no name", (disk, index) => { disk.set("manifest.json", manifest("0.5.4", { name: undefined })); index(); }],
    ["mv2", (disk, index) => { disk.set("manifest.json", manifest("0.5.4", { manifest_version: 2 })); index(); }],
    ["needs a newer Chrome", (disk, index) => { disk.set("manifest.json", manifest("0.5.4", { minimum_chrome_version: "200" })); index(); }],
    ["needs a newer build of this Chrome major", (disk, index) => { disk.set("manifest.json", manifest("0.5.4", { minimum_chrome_version: "142.0.7000" })); index(); }],
    ["classic worker", (disk, index) => { disk.set("manifest.json", manifest("0.5.4", { background: { service_worker: "hub-background.js" } })); index(); }],
    ["options page not indexed", (disk) => {
      const value = JSON.parse(disk.get(HUB_PACKAGE_INDEX));
      delete value.files["hub-settings.html"];
      disk.set(HUB_PACKAGE_INDEX, JSON.stringify(value));
    }],
  ]) {
    const { disk, index } = folder("0.5.4");
    mutate(disk, index);
    const fake = fakeChrome({ disk });
    assert.equal(await updater(fake, clock()).check({ force: true }), "incomplete", label);
    assert.equal(fake.calls.reload, 0, label);
  }
});

test("the backoff survives a fresh worker, and the loop guard compares versions numerically", async () => {
  const { disk } = folder("0.5.4");
  disk.delete("modules/a.js");
  const storage = new Map();
  const time = clock();
  const fake = fakeChrome({ disk, storage });
  assert.equal(await updater(fake, time).check({ force: true }), "incomplete");
  time.advance(10_000);
  const fresh = fakeChrome({ disk, storage });
  assert.equal(await updater(fresh, time).check({ force: true }), "skipped");
  assert.deepEqual(fresh.calls.fetched, []);
  const guarded = fakeChrome({ disk: folder("0.5.4").disk, storage: new Map([[HUB_SELF_UPDATE_KEY, { reloadedFor: "0.5.4.0", from: "0.5.3", at: 1 }]]) });
  assert.equal(await updater(guarded, clock()).check({ force: true }), "already-reloaded");
  assert.equal(guarded.calls.reload, 0);
});

test("the folder changing during the wait cancels this reload", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const time = clock();
  let busy = 1;
  const instance = updater(fake, time, { inFlight: () => busy, sleep: async (ms) => {
    time.advance(ms); busy = 0; disk.set("modules/a.js", "partial");
  } });
  assert.equal(await instance.check({ force: true }), "incomplete");
  assert.equal(fake.calls.reload, 0);
  assert.equal(fake.storage.has(HUB_SELF_UPDATE_KEY), false);
});

test("the final step runs in the worker's exclusive queue; no loop guard means no reload", async () => {
  const { disk } = folder("0.5.4");
  const order = [];
  const fake = fakeChrome({ disk });
  const instance = updater(fake, clock(), { runExclusive: async (operation) => { order.push("queued"); const value = await operation(() => true); order.push("done"); return value; } });
  assert.equal(await instance.check({ force: true }), "reloading");
  assert.deepEqual(order, ["queued", "done"]);
  const unreadable = fakeChrome({ disk });
  unreadable.chrome.storage.local.get = async () => { throw new Error("storage"); };
  assert.equal(await updater(unreadable, clock()).check({ force: true }), "guard-unreadable");
  assert.equal(unreadable.calls.reload, 0);
  const unwritable = fakeChrome({ disk });
  unwritable.chrome.storage.local.set = async () => { throw new Error("storage"); };
  assert.equal(await updater(unwritable, clock()).check({ force: true }), "guard-unwritable");
  assert.equal(unwritable.calls.reload, 0);
});

test("the updater only ever writes its own storage key, so pairing and the enrollment hold survive", async () => {
  const { disk } = folder("0.5.4");
  const hold = { digest: "d".repeat(64), reason: "removed" };
  const storage = new Map([["hubPackagedEnrollmentHold", hold]]);
  const fake = fakeChrome({ disk, storage });
  assert.equal(await updater(fake, clock()).check({ force: true }), "reloading");
  assert.deepEqual(fake.calls.storageSet, [[HUB_SELF_UPDATE_KEY]]);
  assert.deepEqual(storage.get("hubPackagedEnrollmentHold"), hold);
});

test("checks are single-flight and rate-limited between alarm ticks", async () => {
  const { disk } = folder("0.5.3");
  const fake = fakeChrome({ disk });
  const time = clock();
  const instance = updater(fake, time, { minIntervalMs: 60_000 });
  const [a, b] = [instance.check({ force: true }), instance.check({ force: true })];
  assert.equal(a, b);
  assert.equal(await a, "current");
  time.advance(30_000);
  assert.equal(await instance.check(), "skipped");
  time.advance(31_000);
  assert.equal(await instance.check(), "current");
  assert.equal(fake.calls.fetched.length, 2);
});

test("hub-session reports in-flight commands until their reply or deadline", async () => {
  const browserId = "00000000-0000-4000-8000-000000000001";
  const sessionId = "00000000-0000-4000-8000-000000000002";
  const actor = { machineId: "a".repeat(64), agent: "test" };
  let at = 1_000;
  let reply;
  const manager = createHubSession({ browserId, send: () => {}, now: () => at, validateCommand: () => true,
    inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession: (hooks) => { reply = hooks.send; return { dispatch: async () => {}, retire: async () => {} }; } });
  assert.equal(manager.inFlight, 0);
  await manager.receive({ v: 1, type: "session.start", browserId, sessionId, epoch: 1, grantVersion: 1, actor });
  const command = (seq, deadline) => manager.receive({ v: 1, type: "command", browserId, sessionId, epoch: 1, grantVersion: 1, actor,
    commandId: hubCommandId(sessionId, seq), deadline, admissionDeadline: deadline, method: "relay.command", params: { seq, type: "attach", tabId: 1 } });
  await command(1, 20_000);
  await command(2, 5_000);
  assert.equal(manager.inFlight, 2);
  reply({ type: "result", seq: 1, result: {} });
  assert.equal(manager.inFlight, 1);
  at = 6_000; // command 2 is past its deadline: no longer counted as in flight
  assert.equal(manager.inFlight, 0);
  await manager.disconnect();
  assert.equal(manager.inFlight, 0);
});

test("an oversized file is refused while streaming, before it is buffered whole", async () => {
  const { disk } = folder("0.5.4");
  const fake = fakeChrome({ disk });
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  const fetchImpl = async (url, init) => {
    if (!url.endsWith("modules/a.js")) return fake.fetchImpl(url, init);
    return { ok: true, body: { getReader: () => ({ read: async () => { pulled++; return { done: false, value: chunk }; }, cancel: async () => {} }) } };
  };
  const instance = updater({ ...fake, fetchImpl }, clock(), { fetchImpl });
  assert.equal(await instance.check({ force: true }), "incomplete");
  assert.match(instance.logs.at(-1)[1], /modules\/a\.js is too large/u);
  assert.ok(pulled <= 17, `read ${pulled} MiB`);
  assert.equal(fake.calls.reload, 0);
});

test("hub-session counts a dispatch that outlives its command deadline as in flight", async () => {
  const browserId = "00000000-0000-4000-8000-000000000001";
  const sessionId = "00000000-0000-4000-8000-000000000002";
  const actor = { machineId: "a".repeat(64), agent: "test" };
  let at = 1_000;
  let finish;
  const manager = createHubSession({ browserId, send: () => {}, now: () => at, validateCommand: () => true,
    inventory: async () => ({ type: "hello", tabs: [] }),
    createNativeSession: () => ({ dispatch: () => new Promise((resolve) => { finish = resolve; }), retire: async () => {} }) });
  await manager.receive({ v: 1, type: "session.start", browserId, sessionId, epoch: 1, grantVersion: 1, actor });
  const running = manager.receive({ v: 1, type: "command", browserId, sessionId, epoch: 1, grantVersion: 1, actor,
    commandId: hubCommandId(sessionId, 1), deadline: 5_000, admissionDeadline: 5_000, method: "relay.command", params: { seq: 1, type: "attach", tabId: 1 } });
  assert.equal(manager.inFlight, 1);
  at = 6_000; // past the deadline, Chrome still working
  assert.equal(manager.inFlight, 1);
  finish();
  await running;
  assert.equal(manager.inFlight, 0);
});

test("a minimum Chrome version is enforced only when the browser version is known", async () => {
  for (const [userAgent, minimum, expected] of [
    ["Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36", "125", "reloading"],
    ["Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36", "142", "reloading"],
    ["Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36", "143", "incomplete"],
    ["Node.js/22", "125", "incomplete"],
  ]) {
    const { disk, index } = folder("0.5.4");
    disk.set("manifest.json", manifest("0.5.4", { minimum_chrome_version: minimum }));
    index();
    const fake = fakeChrome({ disk });
    assert.equal(await updater(fake, clock(), { userAgent }).check({ force: true }), expected, `${userAgent} / ${minimum}`);
  }
});

/** Timers fired by hand: the queue-wait bound without real time. */
function manualTimers() {
  const pending = new Map();
  let next = 0;
  return { pending, setTimer: (fn) => { pending.set(++next, fn); return next; }, clearTimer: (id) => { pending.delete(id); },
    fireAll: () => { const due = [...pending.values()]; pending.clear(); for (const fn of due) fn(); } };
}
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("v0.5.5: a serial queue that never drains ends the check as queue-busy; the abandoned step never reloads", async () => {
  const { disk } = folder("0.5.5");
  const fake = fakeChrome({ running: "0.5.4", disk });
  const time = clock();
  const timers = manualTimers();
  const serialize = createSerialQueue();
  let release;
  void serialize(() => new Promise((resolve) => { release = resolve; })); // e.g. a cleanup that does not return
  const instance = updater(fake, time, { setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    runExclusive: (operation) => serialize(() => operation(() => true)) });
  const first = instance.check({ force: true });
  await settle();
  assert.equal(timers.pending.size, 1, "the wait is bounded");
  timers.fireAll();
  assert.equal(await first, "queue-busy");
  const last = fake.storage.get(HUB_SELF_UPDATE_LAST_KEY);
  assert.equal(last.outcome, "queue-busy");
  assert.equal(last.target, "0.5.5");
  assert.match(last.reason, /serial queue did not reach the update step in 60 s/u);
  assert.ok(instance.logs.some(([level, line]) => level === "warn" && /no reload \(queue-busy, folder 0\.5\.5\)/u.test(line)));
  // check() is free again; the abandoned step is still queued, so no second step piles up behind it.
  time.advance(61_000);
  assert.equal(await instance.check(), "queue-busy");
  assert.equal(timers.pending.size, 0);
  // The queue drains: the abandoned step runs and does nothing (no reads, no guard).
  const fetched = fake.calls.fetched.length;
  const writes = fake.calls.storageSet.length;
  const get = fake.chrome.storage.local.get;
  const reads = [];
  fake.chrome.storage.local.get = (key) => { reads.push(key); return get(key); };
  release();
  await settle();
  assert.deepEqual(reads, [], "the abandoned step reads nothing");
  fake.chrome.storage.local.get = get;
  assert.equal(fake.calls.reload, 0);
  assert.equal(fake.storage.has(HUB_SELF_UPDATE_KEY), false);
  assert.equal(fake.calls.fetched.length, fetched);
  assert.equal(fake.calls.storageSet.length, writes);
  // The next tick commits and reloads.
  time.advance(61_000);
  assert.equal(await instance.check(), "reloading");
  assert.equal(fake.calls.reload, 1);
});

test("v0.5.5: a step still running when the wait ends is undone and never reloads", async () => {
  const { disk } = folder("0.5.5");
  const fake = fakeChrome({ running: "0.5.4", disk });
  const timers = manualTimers();
  let finishPrepare;
  const abandoned = [];
  const instance = updater(fake, clock(), { setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    prepareReload: () => new Promise((resolve) => { finishPrepare = resolve; }),
    abandonReload: async () => { abandoned.push("carry"); } });
  const result = instance.check({ force: true });
  await settle();
  assert.equal(typeof finishPrepare, "function", "the step is inside prepareReload");
  timers.fireAll();
  assert.equal(await result, "queue-busy");
  assert.match(fake.storage.get(HUB_SELF_UPDATE_LAST_KEY).reason, /still running after 60 s/u);
  finishPrepare(true);
  await settle();
  assert.equal(fake.calls.reload, 0, "an abandoned step must not reload");
  assert.ok(!fake.calls.storageSet.some((keys) => keys.includes(HUB_SELF_UPDATE_KEY)), "no guard is ever written");
  assert.deepEqual(abandoned, ["carry"]);
});

test("v0.5.5: every no-reload outcome is named and the last one is stored", async () => {
  const cases = [
    ["cancelled", { runExclusive: (operation) => operation(() => "a tab revocation is still settling (1; oldest: tab 9, 120 s)") },
      /revocation is still settling.*tab 9/u],
    ["cancelled", { runExclusive: (operation) => operation(() => false) }, /unsafe point/u],
    ["prepare-failed", { prepareReload: async () => "the paused-tab carry could not be saved" }, /carry could not be saved/u],
    ["prepare-failed", { prepareReload: async () => false }, /carry could not be saved/u],
  ];
  for (const [outcome, options, reason] of cases) {
    const fake = fakeChrome({ running: "0.5.4", disk: folder("0.5.5").disk });
    const instance = updater(fake, clock(), options);
    assert.equal(await instance.check({ force: true }), outcome);
    const last = fake.storage.get(HUB_SELF_UPDATE_LAST_KEY);
    assert.deepEqual([last.outcome, last.target], [outcome, "0.5.5"]);
    assert.match(last.reason, reason);
    assert.ok(instance.logs.some(([level, line]) => level === "warn" && reason.test(line)), outcome);
    assert.equal(fake.calls.reload, 0);
  }
  const unreadable = fakeChrome({ running: "0.5.4", disk: folder("0.5.5").disk });
  const get = unreadable.chrome.storage.local.get;
  unreadable.chrome.storage.local.get = async (key) => { if (key === HUB_SELF_UPDATE_KEY) throw new Error("storage"); return get(key); };
  assert.equal(await updater(unreadable, clock()).check({ force: true }), "guard-unreadable");
  assert.match(unreadable.storage.get(HUB_SELF_UPDATE_LAST_KEY).reason, /could not be read/u);
  const unwritable = fakeChrome({ running: "0.5.4", disk: folder("0.5.5").disk });
  const set = unwritable.chrome.storage.local.set;
  unwritable.chrome.storage.local.set = async (value) => { if (HUB_SELF_UPDATE_KEY in value) throw new Error("storage"); return set(value); };
  assert.equal(await updater(unwritable, clock()).check({ force: true }), "guard-unwritable");
  assert.match(unwritable.storage.get(HUB_SELF_UPDATE_LAST_KEY).reason, /could not be written/u);
  const partial = folder("0.5.5");
  partial.disk.set("modules/a.js", "partial");
  const incomplete = fakeChrome({ running: "0.5.4", disk: partial.disk });
  assert.equal(await updater(incomplete, clock()).check({ force: true }), "incomplete");
  assert.match(incomplete.storage.get(HUB_SELF_UPDATE_LAST_KEY).reason, /modules\/a\.js does not match/u);
  // "current" is stored too (logged at info, once), so the settings page can say the folder was checked.
  const current = fakeChrome({ running: "0.5.5", disk: folder("0.5.5").disk });
  const time = clock();
  const steady = updater(current, time);
  assert.equal(await steady.check({ force: true }), "current");
  assert.equal(current.storage.get(HUB_SELF_UPDATE_LAST_KEY).outcome, "current");
  time.advance(61_000);
  assert.equal(await steady.check(), "current");
  assert.equal(steady.logs.length, 1, "an unchanged outcome is not logged again");
  assert.equal(steady.logs[0][0], "info");
});

test("v0.5.5: a step that holds the queue but waits for a Stop says so; a stuck diagnostic write does not hold the check", async () => {
  const { disk } = folder("0.5.5");
  const fake = fakeChrome({ running: "0.5.4", disk });
  const timers = manualTimers();
  let finishStop;
  const stopping = new Promise((resolve) => { finishStop = resolve; });
  const instance = updater(fake, clock(), { setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    // As hub-background: the queue reaches the step, which then waits for a Stop in progress.
    runExclusive: async (operation, entered) => { entered(); await stopping; return operation(() => true); } });
  const set = fake.chrome.storage.local.set;
  fake.chrome.storage.local.set = (value) => (HUB_SELF_UPDATE_LAST_KEY in value ? new Promise(() => {}) : set(value));
  const result = instance.check({ force: true });
  await settle();
  timers.fireAll();
  assert.equal(await result, "queue-busy");
  assert.match(instance.logs.at(-1)[1], /waited 60 s for a Stop to finish/u);
  // A later check while that step still waits names the Stop too.
  assert.equal(await instance.check({ force: true }), "queue-busy");
  assert.match(instance.logs.at(-1)[1], /earlier update step is waiting for a Stop to finish/u);
  finishStop();
  await settle();
  assert.equal(fake.calls.reload, 0);
});

test("v0.5.5: an abandoned step is told at queue entry, before it would wait for a Stop", async () => {
  const { disk } = folder("0.5.5");
  const fake = fakeChrome({ running: "0.5.4", disk });
  const timers = manualTimers();
  const serialize = createSerialQueue();
  let release;
  void serialize(() => new Promise((resolve) => { release = resolve; }));
  const answers = [];
  const instance = updater(fake, clock(), { setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    runExclusive: (operation, entered) => serialize(async () => {
      const go = entered();
      answers.push(go);
      if (go === false) return undefined;
      return operation(() => true);
    }) });
  const result = instance.check({ force: true });
  await settle();
  timers.fireAll();
  assert.equal(await result, "queue-busy");
  release();
  await settle();
  assert.deepEqual(answers, [false]);
  assert.equal(fake.calls.reload, 0);
});

test("v0.5.5: the newest outcome is written after a write still in flight", async () => {
  const { disk } = folder("0.5.5");
  const fake = fakeChrome({ running: "0.5.5", disk });
  const time = clock();
  const set = fake.chrome.storage.local.set;
  let finish;
  fake.chrome.storage.local.set = (value) => (HUB_SELF_UPDATE_LAST_KEY in value && !finish ?
    new Promise((resolve) => { finish = () => resolve(set(value)); }) : set(value));
  const instance = updater(fake, time);
  assert.equal(await instance.check({ force: true }), "current");
  // A half-copied 0.5.6 arrives while the "current" write is still pending.
  for (const [name, text] of folder("0.5.6").disk) disk.set(name, text);
  disk.set("modules/a.js", "partial");
  time.advance(61_000);
  assert.equal(await instance.check(), "incomplete");
  finish();
  await settle();
  assert.equal(fake.storage.get(HUB_SELF_UPDATE_LAST_KEY).outcome, "incomplete");
});
