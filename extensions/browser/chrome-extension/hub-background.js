// Separate opt-in entry point for the Hub developer distribution. It never
// contacts the local OpenClaw gateway or adopts its stored pairing credentials.
import { createHubInstallationStore } from "./modules/hub-installation-store.js";
import { enrollHubBrowser, pairHubBrowser, readPackagedHubConfig } from "./modules/hub-pairing.js";
import { createHubBackoff } from "./modules/hub-reconnect.js";
import { connectHubDevice } from "./modules/hub-device-connection.js";
import { createHubSession } from "./modules/hub-session.js";
import { createHubNativeAdapter } from "./modules/hub-native-adapter.js";
import { createHubLeaveGuard } from "./modules/hub-leave-guard.js";
import { createHubSelfUpdater } from "./modules/hub-self-update.js";
import { createHubAgentWindow } from "./modules/hub-agent-window.js";
import { connectWithHubOriginFailover, readPackagedHubOrigins } from "./modules/hub-origin-failover.js";
import { isHubNativeCommand } from "./modules/hub-method-policy.js";
import { createRelayDebugger } from "./modules/relay-debugger.js";
import { createRelayCommandHandler } from "./modules/relay-command-handler.js";
import { createTabAccessPolicy } from "./modules/tab-access.js";
import { registerTabAccessEvents } from "./modules/tab-access-events.js";
import { createSerialQueue } from "./modules/serial-queue.js";
import { toRelayTabInfo } from "./modules/relay-core.js";

const store = createHubInstallationStore();
const serialize = createSerialQueue();
chrome.action.onClicked.addListener(() => {
  void chrome.runtime.openOptionsPage();
});
let generation = 0;
let connection = null;
let manager = null;
const nativeAdapter = createHubNativeAdapter();
// Answers "Leave site?" only for the agent's own close/navigation commands.
const leaveGuard = createHubLeaveGuard();
let enabled = false;
let state = "unpaired";
let hint = "Pair this browser with Agent Hub.";
let syncing = false;
let stopping = null;
const backoff = createHubBackoff();
// Reloads the extension once its folder holds a complete newer build, at a point
// with no agent command in flight (or after a bounded grace).
// Set while a Stop failed to persist: an automatic reload must not resurrect the unstopped state.
let stopUnpersisted = false;
const updater = createHubSelfUpdater({ inFlight: () => manager?.inFlight ?? 0,
  // The reload commits in the serial queue, after any Stop has persisted, and is
  // abandoned if a Stop begins, a Stop failed, or the owner's pauses change (a
  // revocation still settling, or one that did not make the carry) before reload().
  // stillSafe() names the condition that makes this an unsafe point (the update status shows it).
  runExclusive: (operation, entered = () => true) => serialize(async () => {
    if (entered() === false) return undefined; // the updater stopped waiting for this step
    let stopFailed = false;
    if (stopping) await stopping.catch(() => { stopFailed = true; });
    const epoch = stopEpoch;
    return operation(() => {
      if (stopFailed) return "the last Stop failed";
      if (stopUnpersisted) return "a Stop is not saved yet";
      if (carryPending) return "paused tabs from before the last update are not restored yet";
      if (epoch !== stopEpoch || stopping) return "Stop began";
      if (policy.hasPendingRevocations()) return pendingRevocationReason();
      if (carried !== null && !sameIds(policy.deniedTabIds(), carried)) return "the paused tabs changed during the update";
      return true;
    });
  }),
  prepareReload: carryPausedTabs,
  abandonReload: () => { carried = null; return chrome.storage.local.remove(PAUSED_CARRY_KEY).catch(() => {}); } });
let reconnectTimer;
// Bumped synchronously by every Stop, so attempts already past their reads still see it.
let stopEpoch = 0;
let packaged;
// agent-hub.json is part of the package, so one read per worker lifetime suffices.
const packagedConfig = () => (packaged ??= readPackagedHubConfig().catch(() => null));
// hub-origins.json: the Hub's packaged names (v0.5.4); also fixed for the worker's lifetime.
let packagedOrigins;
const hubAliases = () => (packagedOrigins ??= readPackagedHubOrigins().then((value) => value?.hubOrigins ?? [], () => []));
const agentWindow = createHubAgentWindow({ chromeApi: chrome });
const policy = createTabAccessPolicy({
  groupTitle: "Agent Hub",
  allowIncognito: true,
  getGroupColor: async () => "blue",
  createTabSurface: agentWindow.createTabSurface,
});
// chrome.storage.session (the owner's paused tabs) is cleared by an extension reload.
// The self-update carries the in-memory pauses through its own reload in storage.local;
// tab ids are stable for the browser session, and a stale carry can only over-pause.
const PAUSED_CARRY_KEY = "hubSelfUpdatePausedTabs";
let carried = null;
const sameIds = (left, right) => Array.isArray(right) && left.length === right.length && left.every((id, i) => id === right[i]);
function pendingRevocationReason() {
  const pending = policy.pendingRevocations();
  const oldest = pending.reduce((first, entry) => (entry.since < first.since ? entry : first), pending[0]);
  return `a tab revocation is still settling (${pending.length}; oldest: tab ${oldest?.tabId}, ` +
    `${Math.round((Date.now() - (oldest?.since ?? Date.now())) / 1000)} s)`;
}
async function carryPausedTabs() {
  if (policy.hasPendingRevocations()) return pendingRevocationReason();
  const ids = policy.deniedTabIds();
  try {
    await chrome.storage.local.set({ [PAUSED_CARRY_KEY]: { ids, at: Date.now() } });
    carried = ids;
    return true;
  } catch { return "the paused-tab carry could not be saved"; } // Without it the reload would resume paused tabs.
}
// True once no carried pause is left to apply. Until then connect() refuses, so agents
// never see a tab the owner paused before the reload.
let carryPending = true;
async function restoreCarriedPauses() {
  if (!carryPending) return true;
  try {
    await accessReady;
    const carry = (await chrome.storage.local.get(PAUSED_CARRY_KEY))?.[PAUSED_CARRY_KEY];
    // No expiry: elapsed time cannot prove the browser restarted, and a carry applied
    // after a restart can only pause tabs that reuse an old id (fail closed).
    if (carry && Array.isArray(carry.ids)) await policy.restoreDenied(carry.ids);
    if (carry) await chrome.storage.local.remove(PAUSED_CARRY_KEY);
    carryPending = false;
  } catch {}
  return !carryPending;
}
const accessReady = policy.initialize("all", false);
void accessReady.then(() => serialize(restoreCarriedPauses)).catch(() => {});
const debuggerOwner = createRelayDebugger({ policy,
  requireAutomationAllowed: async () => { if (!enabled) throw new Error("Hub automation is stopped"); } });
async function cleanNative(inherited = false) {
  await debuggerOwner.detachAll(inherited);
  await nativeAdapter.cleanup();
}

function badge() {
  const actor = manager?.actor?.agent;
  void chrome.action.setBadgeText({ text: actor ? "ON" : state === "connected" ? "HUB" : state === "stopped" ? "OFF" : "" });
  void chrome.action.setBadgeBackgroundColor({ color: actor ? "#137333" : "#3155a4" });
  void chrome.action.setTitle({ title: actor ? `Agent Hub: ${actor.slice(0, 128)}` : `Agent Hub: ${state}` });
}
function fail() {
  generation++;
  enabled = false;
  policy.setEnabled(false);
  state = "disconnected";
  hint = "Connection ended. In-flight actions may have an unknown outcome; they will not be replayed.";
  // A pending-approval result has no socket; close() is optional on it.
  connection?.close?.(); connection = null;
  const old = manager; manager = null;
  void old?.disconnect().catch(() => { hint = "Native cleanup is incomplete. Reconnect only after cleanup succeeds."; });
  badge();
  scheduleReconnect();
}
// Socket loss or a failed attempt retries with jittered backoff (capped at 60 s).
// The 30 s alarm is the fallback when Chrome suspends the worker and drops the timer.
function scheduleReconnect() {
  const delay = backoff.fail();
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => { reconnectTimer = undefined; void serialize(() => restore({ due: true })).catch(fail); }, delay);
}
async function inventory() {
  const tabs = await policy.listAccessibleTabs();
  return tabs.filter((tab) => policy.canPublishTab(tab.id)).map(toRelayTabInfo);
}
function scheduleTabsSync() {
  if (syncing) return;
  syncing = true;
  setTimeout(() => {
    syncing = false;
    if (manager?.actor) void inventory().then((tabs) => manager?.event({ type: "tabs", tabs })).catch(fail);
  }, 150);
}
function nativeEvent(frame) {
  try {
    manager?.event(frame);
  } catch { fail(); }
}
async function pauseTab(tabId) { await policy.pause(tabId); await debuggerOwner.detach(tabId); scheduleTabsSync(); }
const removeTabFromGroup = (tabId) => chrome.tabs.ungroup([tabId]);
registerTabAccessEvents({ accessReady, policy, attachments: debuggerOwner.attachments,
  nativeDetached: debuggerOwner.nativeDetached, send: nativeEvent, scheduleTabsSync,
  detachDebugger: debuggerOwner.detach, pauseTab, removeTabFromOpenClawGroup: removeTabFromGroup,
  runAccessMutation: serialize, interceptEvent: leaveGuard.intercept });

function stop() {
  if (stopping) return stopping;
  stopEpoch++;
  clearTimeout(reconnectTimer); reconnectTimer = undefined;
  enabled = false;
  policy.setEnabled(false);
  state = "stopped"; hint = "Remote control is stopped until you choose Connect.";
  const old = manager; manager = null;
  // Emit stopped before retiring the socket generation; native admission is
  // already disabled. Cleanup acknowledgment may be superseded by disconnect.
  const cleanup = old?.stop();
  generation++;
  stopping = (async () => {
    try {
      stopUnpersisted = true;
      const saved = await store.read();
      if (saved) await store.setStopped(true);
      // Unpaired: Stop must also keep the packaged key from enrolling on the next wake.
      if (!saved?.browserId) {
        const config = await packagedConfig();
        if (config) await writeHold({ digest: await keyDigest(config.enrollmentKey), reason: "stopped" });
      }
      stopUnpersisted = false;
      await cleanup;
    } finally {
      connection?.close?.(); connection = null;
      await cleanNative(); badge();
    }
  })();
  const pending = stopping;
  void pending.finally(() => { if (stopping === pending) stopping = null; }).catch(() => {});
  return pending;
}
// epoch: the Stop count when the user's action arrived, so a Connect queued
// before a Stop cannot undo it; automatic attempts capture it after any Stop.
async function connect({ manual = false, epoch: arrived } = {}) {
  if (stopping) await stopping;
  const epoch = arrived ?? stopEpoch;
  await accessReady;
  if (state === "connecting" || state === "connected") return;
  const record = await store.read();
  if (!record?.browserId) throw new Error("Pair this browser first");
  if (epoch !== stopEpoch) return;
  if (!await restoreCarriedPauses()) throw new Error("Paused tabs from before the update could not be restored");
  // An automatic attempt may have been queued before a Stop; only the user undoes Stop.
  if (!manual && record.stopped) {
    state = "stopped"; hint = "Remote control is stopped until you choose Connect."; badge();
    return;
  }
  const attempt = ++generation;
  const isCurrent = () => attempt === generation;
  enabled = false; policy.setEnabled(false);
  connection?.close?.(); connection = null;
  await manager?.disconnect(); manager = null;
  // Chrome enforces debugger ownership by extension ID. This drains this
  // extension's inherited native hosts after an MV3 worker restart.
  await cleanNative(true);
  if (!isCurrent() || epoch !== stopEpoch) return;
  await store.setStopped(false);
  // The persisted state is now the one the user chose, unless a newer Stop began.
  if (manual && isCurrent() && epoch === stopEpoch && !stopping) stopUnpersisted = false;
  if (!isCurrent()) return;
  state = "connecting"; hint = "Checking approval and connecting…"; badge();
  const sessionManager = createHubSession({ browserId: record.browserId,
    send: (frame) => {
      if (!isCurrent()) {
        if (frame.type === "session.cleaned" || frame.type === "stopped") return;
        throw new Error("Connection retired");
      }
      connection.send(frame);
    },
    validateCommand: (frame) => isHubNativeCommand(frame, { assignedSeq: true }),
    inventory: async () => ({ type: "hello", userAgent: navigator.userAgent,
      browserVersion: /Chrom(?:e|ium)\/[\d.]+/u.exec(navigator.userAgent)?.[0] ?? "Chrome/unknown",
      extensionVersion: chrome.runtime.getManifest().version, tabs: await inventory() }),
    createNativeSession: (hooks) => {
      const owner = debuggerOwner.createOwner(() => isCurrent() && enabled && hooks.isCurrent());
      const dispatch = createRelayCommandHandler({ ...hooks, isCurrent: owner.isCurrent,
        attachDebugger: owner.attach, detachDebugger: owner.detach, captureDebugger: owner.capture,
        captureAccess: (tabId, method) => policy.capture(tabId, method), requireAccessibleTab: owner.requireTab,
        requireNavigatedTab: (tabId, epoch) => owner.requireTab(tabId, epoch, true),
        createTab: (frame, operation) => policy.createTab(frame, operation),
        focusWindowForTab: async (tab) => { if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true }); },
        scheduleTabsSync,
        guardNavigation: leaveGuard.navigation,
        closeTab: leaveGuard.close,
        beforeNativeCommand: (target, method, params, assertCurrent) => {
          const attachment = owner.capture(target.tabId);
          return nativeAdapter.prepare(target, method, params, () => { assertCurrent(); attachment(); });
        },
        navigateTab: (tabId, epoch, params, current, sendCommand) => {
          const native = debuggerOwner.attachments.get(tabId);
          return policy.navigateTab(tabId, epoch, params,
            () => debuggerOwner.attachments.get(tabId) === native ? native?.epoch : undefined,
            current, sendCommand);
        },
      });
      return { dispatch, retire: async () => { await owner.retire(); await nativeAdapter.cleanup(); } };
    },
  });
  manager = sessionManager;
  const aliases = await hubAliases();
  if (!isCurrent()) return;
  // The stored origin first; another packaged name only when that one is unreachable or
  // refuses the proof, and the name that accepts it is saved. No new pairing, same key.
  const candidate = await connectWithHubOriginFailover({ record, aliases, isCurrent,
    migrate: (from, to) => store.migrateHubOrigin({ browserId: record.browserId, from, to, aliases }),
    connect: (hubOrigin) => connectHubDevice({ hubOrigin, browserId: record.browserId,
      privateKey: record.privateKey, isCurrent,
      cleanup: () => cleanNative(true),
      onReady: () => {
        if (!isCurrent()) return;
        backoff.reset(); clearTimeout(reconnectTimer); reconnectTimer = undefined;
        enabled = true; policy.setEnabled(true); state = "connected"; hint = "Connected. Approved agents can access ordinary browser tabs without per-page sharing."; badge();
        void updater.check({ force: true });
      },
      onFrame: async (frame) => { if (!isCurrent()) return; await sessionManager.receive(frame); badge(); },
      onClose: () => { if (isCurrent()) fail(); },
  }) });
  if (!isCurrent()) { candidate.close?.(); return; }
  connection = candidate;
  if (candidate.state === "pending") {
    state = "pending"; hint = "Confirm this browser and choose agents in your Hub manager."; badge();
    scheduleReconnect();
  }
}

// A packaged enrollment that the Hub refused, or whose pairing the user removed,
// is held so the worker does not re-register on every wake. The hold names the key
// by digest only; a new folder with a new key enrolls again.
const HOLD_KEY = "hubPackagedEnrollmentHold";
async function keyDigest(key) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
// Both throw on storage failure: Stop/Remove must not report success without the
// hold, and an unreadable hold must not let a wake enroll.
async function readHold() {
  return (await chrome.storage.local.get(HOLD_KEY))?.[HOLD_KEY] ?? null;
}
async function writeHold(value) {
  if (value) await chrome.storage.local.set({ [HOLD_KEY]: value });
  else await chrome.storage.local.remove(HOLD_KEY);
}
const refusedHint = "Agent Hub refused this extension's enrollment key. Ask the Hub owner for a new extension folder.";
/** Registers with the packaged key when there is no pairing; returns the stored record or null. */
async function enrollPackaged({ manual = false, epoch = stopEpoch } = {}) {
  const config = await packagedConfig();
  if (!config) return null;
  const digest = await keyDigest(config.enrollmentKey);
  let hold;
  try { hold = await readHold(); } catch {
    if (!manual) return null; // Fail closed: only the user's own action enrolls past an unreadable hold.
    hold = null;
  }
  if (hold?.digest === digest && !manual) {
    if (hold.reason === "refused") { state = "refused"; hint = refusedHint; badge(); }
    return null;
  }
  // A Stop after the user's action arrived (or during this one) keeps its hold.
  if (epoch !== stopEpoch) return null;
  if (hold) await writeHold(null);
  const attempt = ++generation;
  state = "enrolling"; hint = "Registering this browser with Agent Hub…"; badge();
  try {
    await enrollHubBrowser({ ...config, store, isCurrent: () => attempt === generation });
  } catch (error) {
    const status = error?.status;
    // 401/403 (unknown or revoked key) is permanent for this key. Anything else, including
    // a 400 from a Hub that predates enrollment keys, retries with backoff.
    if (status === 401 || status === 403) {
      // A lost refusal hold only costs one more redeem on a later wake.
      await writeHold({ digest, reason: "refused" }).catch(() => {});
      state = "refused"; hint = refusedHint; badge();
      return null;
    }
    throw error;
  }
  // A Stop during the redeem wins over the unstopped registration it just saved.
  if (epoch !== stopEpoch) { await store.setStopped(true); return null; }
  return store.read();
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("hub-settings.html")) return false;
  if (!message || typeof message.type !== "string" || !message.type.startsWith("hub.")) return false;
  const epoch = stopEpoch;
  if (message.type === "hub.stop") {
    void stop().then(() => reply({ ok: true })).catch(() => reply({ ok: false, error: "Native cleanup or Stop persistence failed." }));
    return true;
  }
  void serialize(async () => {
    try {
      await accessReady;
      if (message.type === "hub.status") {
        const record = await store.read();
        return { ok: true, state, hint, actor: manager?.actor?.agent ?? null,
          hubOrigin: record?.hubOrigin ?? null, browserId: record?.browserId ?? null, fingerprint: record?.fingerprint ?? null,
          packaged: Boolean(await packagedConfig()) };
      }
      if (message.type === "hub.exportPublicKey") {
        const record = await store.read();
        if (!record?.publicKeySpki) throw new Error("No installation public key exists");
        return { ok: true, publicKeySpki: record.publicKeySpki };
      }
      if (message.type === "hub.pair") {
        const attempt = ++generation;
        await pairHubBrowser({ ...message, store, isCurrent: () => attempt === generation });
        state = "pending"; hint = "Browser registered. Confirm its fingerprint and choose agents in your Hub manager."; badge();
      } else if (message.type === "hub.connect") { backoff.reset(); await connect({ manual: true, epoch }); }
      else if (message.type === "hub.enroll") {
        backoff.reset();
        if ((await store.read())?.browserId) throw new Error("This browser is already paired");
        if (!await packagedConfig()) throw new Error("This extension folder has no enrollment key");
        if (!await enrollPackaged({ manual: true, epoch })) throw new Error(epoch === stopEpoch ? hint : "Remote control was stopped");
        await connect({ manual: true, epoch });
      } else if (message.type === "hub.remove") {
        await stop();
        // Keep the packaged key from silently re-registering what the user removes. The hold
        // lands first: if it cannot be saved, the stopped pairing stays rather than re-enrolling.
        const config = await packagedConfig();
        if (config) await writeHold({ digest: await keyDigest(config.enrollmentKey), reason: "removed" });
        await store.remove();
        state = "unpaired"; hint = "Local pairing removed. Revoke its old entry in your Hub manager."; badge();
      }
      else if (message.type !== "hub.pair") throw new Error("Unknown Hub action");
      return { ok: true };
    } catch (error) {
      if (message.type === "hub.connect" || message.type === "hub.enroll") fail();
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 256) : "Hub action failed" };
    }
  }).then(reply);
  return true;
});

async function restore({ due = false } = {}) {
  // Retried on every wake, so a stopped or held installation does not keep blocking updates.
  await restoreCarriedPauses();
  if (["connecting", "connected"].includes(state)) return;
  // A Stop that failed to persist must not be undone by an automatic connect or enrolment.
  if (stopUnpersisted) return;
  // A scheduled retry owns the next attempt; wakes before it must not shorten the backoff.
  if (!due && backoff.wait() > 0) return;
  // A Stop that begins during the reads below must win over this automatic attempt.
  const epoch = stopEpoch;
  let record = await store.read();
  if (!record?.browserId) record = await enrollPackaged({ epoch });
  if (record?.browserId && !record.stopped) await connect({ epoch });
  else if (record?.browserId) { state = "stopped"; hint = "Remote control is stopped until you choose Connect."; badge(); }
}
chrome.alarms.create("hub-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "hub-reconnect") return;
  void serialize(restore).catch(fail);
  void updater.check();
});
// Worker start already runs restore below; these listeners make install and browser
// startup wake the worker even when nothing else would.
chrome.runtime.onInstalled.addListener(() => { void serialize(restore).catch(fail); });
chrome.runtime.onStartup.addListener(() => { void serialize(restore).catch(fail); });
void serialize(async () => { await accessReady; await cleanNative(true); await restore(); }).catch(fail);
void updater.check({ force: true });
