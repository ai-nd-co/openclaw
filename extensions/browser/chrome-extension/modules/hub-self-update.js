import { parseStrictJsonObject, hasExactKeys } from "./strict-json.js";

// The unpacked folder is overwritten in place by a new build. Chrome serves
// chrome-extension:// resources straight from that folder on every request
// (extension_protocols.cc stats and streams the file; "cache-control: no-cache"),
// so the worker can see a newer manifest on disk and reload itself.
//
// A reload of an unpacked folder that is mid-copy can leave Chrome unable to load
// the extension at all, so the build writes HUB_PACKAGE_INDEX (version + SHA-256 of
// every packaged file): reload only when every listed file on disk matches it.
// agent-hub.json is never listed; an enrolled folder keeps its own.
export const HUB_PACKAGE_INDEX = "hub-files.json";
export const HUB_SELF_UPDATE_KEY = "hubSelfUpdate";
export const HUB_SELF_UPDATE_RETRY_KEY = "hubSelfUpdateRetry";
// {outcome, target, reason, at}: the last check that did not reload, for the settings page.
export const HUB_SELF_UPDATE_LAST_KEY = "hubSelfUpdateLast";
const LAST_REFRESH_MS = 10 * 60_000;
const FILE_MAX_BYTES = 16 * 1024 * 1024;
const PACKAGE_MAX_BYTES = 64 * 1024 * 1024;
const VERIFY_TIMEOUT_MS = 20_000;
const COMPONENT = /^(0|[1-9]\d{0,4})$/u;
const INDEX_PATH = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/u;

/** Parses a Chrome extension version (1-4 integers, each 0..65535); null when invalid. */
function parseVersion(value) {
  if (typeof value !== "string") return null;
  const parts = value.split(".");
  if (parts.length > 4 || !parts.every((part) => COMPONENT.test(part) && Number(part) <= 65_535)) return null;
  const numbers = parts.map(Number);
  return numbers.some(Boolean) ? numbers : null; // Chrome rejects an all-zero version
}

/** The running browser's Chrome major version, or null when the user agent does not say. */
function chromeMajor(userAgent = globalThis.navigator?.userAgent) {
  const match = /Chrom(?:e|ium)\/(\d+)\./u.exec(String(userAgent ?? ""));
  return match ? Number(match[1]) : null;
}

/** Compares Chrome extension versions; returns NaN when either is not a valid version. */
export function compareExtensionVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return Number.NaN;
  for (let i = 0; i < 4; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

/** Validates a package index; returns {version, files: Map<path, sha256>} or null. */
export function parseHubPackageIndex(text) {
  if (typeof text !== "string" || text.length > 65_536) return null;
  const value = parseStrictJsonObject(text);
  if (!value || !hasExactKeys(value, ["version", "files"]) || !parseVersion(value.version) ||
      value.files === null || typeof value.files !== "object" || Array.isArray(value.files)) return null;
  const files = new Map();
  for (const [name, digest] of Object.entries(value.files)) {
    const folded = name.toLowerCase();
    if (!INDEX_PATH.test(name) || name.split("/").some((part) => part === "." || part === ".." || part.endsWith(".")) ||
        folded === "agent-hub.json" || folded === HUB_PACKAGE_INDEX ||
        typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) return null;
    files.set(name, digest);
  }
  if (!files.has("manifest.json") || files.size > 512) return null;
  return { version: value.version, files };
}

/**
 * runExclusive(operation, entered) runs operation(stillSafe) in the worker's serial queue,
 * calling entered() when the queue reaches it, before it waits for any Stop (false: the
 * updater stopped waiting for this step; return at once without operation);
 * stillSafe() returns true, or false / a reason string when something (Stop) must
 * not be cut by the reload. prepareReload() persists what must outlive the reload;
 * anything but true (false or a reason string) cancels it. The updater waits at most
 * queueWaitMs for its queued step; after that the step is marked so it does nothing
 * (and can never reload) if it runs later, and the check ends as "queue-busy".
 */
export function createHubSelfUpdater({ chromeApi = globalThis.chrome, fetchImpl = (...args) => globalThis.fetch(...args),
  cryptoApi = globalThis.crypto, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  inFlight = () => 0, runExclusive = (operation) => operation(() => true), prepareReload = async () => true,
  abandonReload = async () => {}, log = globalThis.console, userAgent = globalThis.navigator?.userAgent,
  monotonic = () => globalThis.performance.now(), setTimer = setTimeout, clearTimer = clearTimeout,
  queueWaitMs = 60_000, minIntervalMs = 60_000, graceMs = 35_000, pollMs = 1_000, retryMinMs = 60_000, retryMaxMs = 15 * 60_000 } = {}) {
  let checking = null;
  let lastCheck = -Infinity;
  let retry = null; // {retryAt, retryDelay}; persisted so a fresh worker keeps the backoff
  let announced;
  let waiting = null; // a step abandoned while still waiting in the queue
  let recorded = null; // {key} of the last outcome seen (one console line per change)
  let writing = false; // at most one HUB_SELF_UPDATE_LAST_KEY write in flight, off the check's path
  let unwritten = null; // the newest outcome not yet written while one is in flight
  let written = -Infinity; // when HUB_SELF_UPDATE_LAST_KEY was last written successfully
  // A guard written by this worker for a commit it then undid is not a reload that
  // happened; one written by any other worker, or by this one before it called reload(), is.
  const worker = cryptoApi.randomUUID();
  const reloadCalledFor = new Set();
  const local = chromeApi.storage.local;
  // budget: {left: bytes, signal}; the signal bounds the whole verification pass.
  const read = async (name, budget) => {
    const response = await fetchImpl(chromeApi.runtime.getURL(name), { cache: "no-store", ...(budget.signal ? { signal: budget.signal } : {}) });
    if (!response?.ok) throw new Error(`${name} is unreadable`);
    const limit = Math.min(FILE_MAX_BYTES, budget.left);
    const tooLarge = () => new Error(`${name} is too large`);
    let bytes;
    const reader = response.body?.getReader?.();
    if (reader) {
      // Stream with a cap: Chrome's file loader need not declare a Content-Length.
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { void reader.cancel().catch(() => {}); throw tooLarge(); }
        chunks.push(value);
      }
      bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > limit) throw tooLarge();
    }
    budget.left -= bytes.byteLength;
    return bytes;
  };
  const newBudget = (left) => ({ left, signal: globalThis.AbortSignal?.timeout?.(VERIFY_TIMEOUT_MS) });
  const hex = async (bytes) => Array.from(new Uint8Array(await cryptoApi.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  const text = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parseManifest = (bytes) => {
    const manifest = parseStrictJsonObject(text(bytes));
    if (!manifest || !parseVersion(manifest.version)) throw new Error("manifest.json has no valid version");
    return manifest;
  };
  /** Throws unless the folder holds a complete, loadable build of `version`. */
  const verify = async (version) => {
    const budget = newBudget(PACKAGE_MAX_BYTES);
    const index = parseHubPackageIndex(text(await read(HUB_PACKAGE_INDEX, budget)));
    if (!index) throw new Error(`${HUB_PACKAGE_INDEX} is missing or invalid`);
    if (index.version !== version) throw new Error(`${HUB_PACKAGE_INDEX} is for ${index.version}`);
    let manifest;
    for (const [name, digest] of index.files) {
      const bytes = await read(name, budget);
      if (await hex(bytes) !== digest) throw new Error(`${name} does not match ${HUB_PACKAGE_INDEX}`);
      // Parse the very bytes that were hashed.
      if (name === "manifest.json") manifest = parseManifest(bytes);
    }
    if (manifest.version !== version) throw new Error("manifest.json changed during verification");
    if (manifest.manifest_version !== 3 || typeof manifest.name !== "string" || !manifest.name) {
      throw new Error("manifest.json is not a loadable MV3 manifest");
    }
    const worker = manifest.background?.service_worker;
    if (typeof worker !== "string" || !index.files.has(worker) || manifest.background.type !== "module") {
      throw new Error(`the module service worker is not in ${HUB_PACKAGE_INDEX}`);
    }
    const major = chromeMajor(userAgent);
    const minimum = manifest.minimum_chrome_version;
    if (minimum !== undefined) {
      // The user agent names only the major version, so a minimum beyond the major
      // (or an unknown browser version) cannot be shown to load: wait for the user.
      const required = typeof minimum === "string" ? parseVersion(minimum) : null;
      if (!required || major === null || required[0] > major || (required[0] === major && required.slice(1).some(Boolean))) {
        throw new Error(`it needs Chrome ${String(minimum).slice(0, 16)}`);
      }
    }
    const options = manifest.options_ui?.page;
    if (options !== undefined && (typeof options !== "string" || !index.files.has(options))) {
      throw new Error(`the options page is not in ${HUB_PACKAGE_INDEX}`);
    }
  };
  const loadRetry = async () => {
    if (retry) return retry;
    try {
      const saved = (await local.get(HUB_SELF_UPDATE_RETRY_KEY))?.[HUB_SELF_UPDATE_RETRY_KEY];
      retry = Number.isFinite(saved?.retryAt) && Number.isFinite(saved?.retryDelay) ?
        { retryAt: saved.retryAt, retryDelay: Math.min(Math.max(saved.retryDelay, retryMinMs), retryMaxMs) } : null;
    } catch { retry = null; }
    return (retry ??= { retryAt: 0, retryDelay: retryMinMs });
  };
  const saveRetry = async (value) => {
    retry = value;
    try {
      if (value.retryAt) await local.set({ [HUB_SELF_UPDATE_RETRY_KEY]: value });
      else await local.remove?.(HUB_SELF_UPDATE_RETRY_KEY);
    } catch {}
  };
  const backOff = async (running, version, error) => {
    const delay = retry.retryDelay;
    log.warn?.(`Agent Hub Browser: folder holds ${version} but it is not complete (${error.message.slice(0, 160)}); ` +
      `staying on ${running}, retrying in ${Math.round(delay / 1000)} s`);
    await saveRetry({ retryAt: now() + delay, retryDelay: Math.min(delay * 2, retryMaxMs) });
    return { outcome: "incomplete", reason: error.message.slice(0, 160), logged: true };
  };
  const GUARD_UNREADABLE = { outcome: "guard-unreadable", reason: `${HUB_SELF_UPDATE_KEY} in chrome.storage.local could not be read` };
  const ALREADY = { outcome: "already-reloaded", logged: true,
    reason: "a reload for this version was already attempted and the old version still runs; " +
      "a manual Reload resumes paused tabs, so use it only after Stop remote control has completed" };
  const unsafe = (value, fallback) => (typeof value === "string" && value ? value.slice(0, 200) : fallback);
  /** Runs operation(stillSafe, step) in runExclusive, waiting at most queueWaitMs for it. */
  const exclusive = (operation) => {
    if (waiting) {
      return Promise.resolve({ outcome: "queue-busy", reason: waiting.entered ? "an earlier update step is waiting for a Stop to finish" :
        "an earlier update step is still waiting in the worker's serial queue" });
    }
    return new Promise((resolve, reject) => {
      const step = { abandoned: false, entered: false, started: false };
      const seconds = Math.round(queueWaitMs / 1000);
      const timer = setTimer(() => {
        step.abandoned = true;
        if (!step.started) waiting = step;
        resolve({ outcome: "queue-busy", reason: step.started ? `the update step was still running after ${seconds} s` :
          step.entered ? `the update step waited ${seconds} s for a Stop to finish` :
          `the worker's serial queue did not reach the update step in ${seconds} s (an earlier task is still running)` });
      }, queueWaitMs);
      const entered = () => {
        if (step.abandoned) { if (waiting === step) waiting = null; return false; }
        step.entered = true;
        return true;
      };
      Promise.resolve().then(() => runExclusive((stillSafe = () => true) => {
        if (waiting === step) waiting = null;
        if (step.abandoned) return { outcome: "queue-busy", reason: "abandoned" }; // nobody waits for it any more
        step.started = true;
        return operation(stillSafe, step);
      }, entered)).finally(() => { clearTimer(timer); if (waiting === step) waiting = null; }).then(resolve, reject);
    });
  };
  const readGuard = async () => (await local.get(HUB_SELF_UPDATE_KEY))?.[HUB_SELF_UPDATE_KEY] ?? null;
  const alreadyReloaded = (state, running, version) => {
    const attempted = [...reloadCalledFor].some((target) => compareExtensionVersions(target, version) === 0) ||
      (compareExtensionVersions(state?.reloadedFor, version) === 0 && state.by !== worker);
    if (!attempted) return false;
    if (announced !== version) {
      announced = version;
      log.warn?.(`Agent Hub Browser: already reloaded once for ${version} but still running ${running}; ` +
        "not reloading again for this version. A manual Reload in chrome://extensions resumes paused tabs; " +
        "use it only after Stop remote control has completed.");
    }
    return true;
  };
  /** Returns {outcome, target?, reason?}. */
  const run = async () => {
    const running = chromeApi.runtime.getManifest().version;
    let version;
    try { version = parseManifest(await read("manifest.json", newBudget(FILE_MAX_BYTES))).version; } catch (error) {
      return backOff(running, "an unreadable version", error);
    }
    if (!(compareExtensionVersions(version, running) > 0)) {
      if (retry.retryAt) await saveRetry({ retryAt: 0, retryDelay: retryMinMs });
      return { outcome: "current", target: version, reason: `the folder holds ${version}, running ${running}` };
    }
    const result = await commit(running, version);
    return { target: version, ...result };
  };
  const commit = async (running, version) => {
    // Fail closed: without the loop guard there is no reload.
    try { if (alreadyReloaded(await readGuard(), running, version)) return ALREADY; } catch { return GUARD_UNREADABLE; }
    try { await verify(version); } catch (error) { return backOff(running, version, error); }
    // Safe point: no agent command in flight, or the grace has passed.
    const deadline = monotonic() + graceMs;
    for (;;) {
      while (inFlight() > 0 && monotonic() < deadline) await sleep(pollMs);
      const outcome = await exclusive(async (stillSafe, step) => {
        // A step the updater stopped waiting for must never reload.
        const safe = () => (step.abandoned ? "the update step was abandoned (queue wait exceeded)" : stillSafe());
        const cancelled = (value) => ({ outcome: "cancelled", reason: unsafe(value, "a Stop, revocation or pause change made this an unsafe point") });
        let previous;
        try { previous = await readGuard(); } catch { return GUARD_UNREADABLE; }
        if (alreadyReloaded(previous, running, version)) return ALREADY;
        // The folder may have changed since the first check; this is the last read before the reload.
        try { await verify(version); } catch (error) {
          return step.abandoned ? { outcome: "queue-busy", reason: "abandoned" } : backOff(running, version, error);
        }
        const busy = () => inFlight() > 0 && monotonic() < deadline;
        if (busy()) return { outcome: "busy" };
        let verdict = safe();
        if (verdict !== true) return cancelled(verdict);
        const prepared = await prepareReload();
        if (prepared !== true) return { outcome: "prepare-failed", reason: unsafe(prepared, "the paused-tab carry could not be saved") };
        // Abandoned or unsafe while the carry was written: no guard is written at all.
        verdict = safe();
        if (busy() || verdict !== true) {
          await abandonReload();
          verdict = safe();
          return verdict === true ? { outcome: "busy" } : cancelled(verdict);
        }
        try {
          await local.set({ [HUB_SELF_UPDATE_KEY]: { reloadedFor: version, from: running, at: now(), by: worker } });
        } catch {
          await abandonReload();
          return { outcome: "guard-unwritable", reason: `${HUB_SELF_UPDATE_KEY} in chrome.storage.local could not be written` };
        }
        // A command admitted, a Stop begun or the wait abandoned during the writes: undo the commitment.
        verdict = safe();
        if (busy() || verdict !== true) {
          try {
            if (previous) await local.set({ [HUB_SELF_UPDATE_KEY]: previous });
            else await local.remove(HUB_SELF_UPDATE_KEY);
          } catch {}
          await abandonReload();
          verdict = safe();
          return verdict === true ? { outcome: "busy" } : cancelled(verdict);
        }
        const left = inFlight();
        if (left > 0) {
          log.warn?.(`Agent Hub Browser: reloading ${running} -> ${version} with ${left} agent command(s) still in flight ` +
            `after a ${Math.round(graceMs / 1000)} s grace; their outcome is unknown`);
        } else log.info?.(`Agent Hub Browser: reloading ${running} -> ${version} from the updated folder`);
        reloadCalledFor.add(version);
        chromeApi.runtime.reload();
        return { outcome: "reloading" };
      });
      if (outcome.outcome !== "busy") return outcome;
      await sleep(pollMs);
    }
  };
  /** Names a check that did not reload: one log line per change (unless already logged), and the last one in storage. */
  const report = async ({ outcome, target = null, reason = null, logged = false }) => {
    if (outcome === "reloading" || outcome === "skipped") return;
    // Ages ("12 s") change on every check; they are shown but do not make a new outcome.
    const key = JSON.stringify([outcome, target, String(reason).replace(/\d+ s\b/gu, "N s")]);
    const at = now();
    const changed = recorded?.key !== key;
    if (changed && !logged) {
      const line = `Agent Hub Browser: no reload (${outcome}${target ? `, folder ${String(target).slice(0, 32)}` : ""}): ${reason ?? "no reason given"}`;
      if (outcome === "current") log.info?.(line); else log.warn?.(line);
    }
    recorded = { key };
    if (!changed && at - written < LAST_REFRESH_MS) return;
    unwritten = { outcome, target, reason, at };
    if (writing) return; // the write in flight flushes the newest outcome after it
    writing = true;
    try {
      while (unwritten) {
        const value = unwritten;
        unwritten = null;
        try { await local.set({ [HUB_SELF_UPDATE_LAST_KEY]: value }); written = value.at; } catch { written = -Infinity; }
      }
    } finally { writing = false; }
  };
  return {
    /** Checks the folder at most once per interval (and not during a retry backoff). */
    check({ force = false } = {}) {
      if (checking) return checking;
      checking = (async () => {
        const at = now();
        if (!force && at - lastCheck < minIntervalMs) return "skipped";
        if (at < (await loadRetry()).retryAt) return "skipped";
        lastCheck = at;
        const result = await run().catch((error) => ({ outcome: "failed", reason: String(error?.message ?? error).slice(0, 160) }));
        void report(result); // diagnostics only: a storage write that never settles must not hold the check
        return result.outcome;
      })().catch(() => "failed").finally(() => { checking = null; });
      return checking;
    },
  };
}
