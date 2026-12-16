import { resolveProfile, type ResolvedBrowserProfile } from "../config.js";
import type { HubBrowserAccess } from "../extension-relay/relay-access.js";
import { getPwAiModule } from "../pw-ai-module.js";
import { getOrCreateProfileRuntime, getProfileLifecycle, isBrowserRuntimeRunning } from "../server-context.lifecycle.js";
import type { BrowserServerState, ProfileRuntimeState } from "../server-context.types.js";
import { connectHubBrowserAccess } from "./browser-access.js";

type ActiveHubProfile = { key: string; access: HubBrowserAccess & { cdpUrl: string } };
const activeProfiles = new WeakMap<ProfileRuntimeState, ActiveHubProfile>();
const pendingProfiles = new WeakMap<ProfileRuntimeState, Promise<HubBrowserAccess>>();

/** Profile lifecycle owns the authenticated lease; ordinary routes retain their existing actions. */
export async function ensureHubBrowserForProfile(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
  signal?: AbortSignal,
): Promise<HubBrowserAccess> {
  signal?.throwIfAborted();
  if (profile.driver !== "hub" || !profile.hub) throw new Error("Hub browser profile settings are required");
  const desired = resolveProfile(state.resolved, profile.name);
  if (desired?.driver !== "hub" || !desired.hub) throw new Error("Hub browser profile was removed");
  const runtime = getOrCreateProfileRuntime(state, desired);
  const actor = getProfileLifecycle(runtime);
  const lifecycleSignal = actor.controller.signal;
  const hub = desired.hub;
  const key = JSON.stringify(hub);
  const assertProfile = () => {
    if (!isBrowserRuntimeRunning(state) || state.profiles.get(profile.name) !== runtime ||
        lifecycleSignal.aborted || actor.terminal || actor.transitionReason || actor.blockedReason ||
        JSON.stringify(resolveProfile(state.resolved, profile.name)?.hub) !== key) {
      throw new Error("Hub browser profile lease was superseded");
    }
  };
  assertProfile();
  const current = activeProfiles.get(runtime);
  if (current?.key === key && current.access.client.connected && state.extensionRelays?.get(profile.name) === current.access) {
    current.access.client.assertCurrent();
    Object.assign(profile, runtime.profile);
    return current.access;
  }
  const pending = pendingProfiles.get(runtime);
  if (pending) {
    const access = await pending;
    signal?.throwIfAborted(); assertProfile(); Object.assign(profile, runtime.profile);
    return access;
  }
  const starting = (async () => {
    const old = state.extensionRelays?.get(profile.name);
    if (old) await old.close();
    assertProfile();
    const fingerprint = process.env[hub.fingerprintEnv]?.trim();
    if (!fingerprint) throw new Error(`Set ${hub.fingerprintEnv} for Hub browser profile "${profile.name}"`);
    const access = await connectHubBrowserAccess({ hubOrigin: hub.origin, browserId: hub.browserId,
      agent: hub.agent, fingerprint }, assertProfile);
    const map = state.extensionRelays ??= new Map();
    const closeNative = access.close;
    let closing: Promise<void> | undefined;
    access.close = () => closing ??= (async () => {
      try {
        const pw = await getPwAiModule({ mode: "strict" });
        await pw?.closePlaywrightBrowserConnection({ cdpUrl: access.cdpUrl });
      } finally {
        await closeNative();
        if (map.get(profile.name) === access) map.delete(profile.name);
        if (activeProfiles.get(runtime)?.access === access) activeProfiles.delete(runtime);
      }
    })();
    try {
      assertProfile();
      signal?.throwIfAborted();
      state.resolved.hubBrowserEndpoints = { ...state.resolved.hubBrowserEndpoints, [profile.name]: access.cdpUrl };
      Object.assign(profile, desired, { cdpUrl: access.cdpUrl });
      Object.assign(runtime.profile, profile);
      map.set(profile.name, access);
      activeProfiles.set(runtime, { key, access });
      return access;
    } catch (error) { await access.close(); throw error; }
  })();
  pendingProfiles.set(runtime, starting);
  try { return await starting; }
  finally { if (pendingProfiles.get(runtime) === starting) pendingProfiles.delete(runtime); }
}
