import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ connect: vi.fn(), closePw: vi.fn() }));
vi.mock("./browser-access.js", () => ({ connectHubBrowserAccess: mocks.connect }));
vi.mock("../server-context.lifecycle.js", () => {
  const actors = new WeakMap<object, {controller: AbortController}>();
  return {
    isBrowserRuntimeRunning: () => true,
    getOrCreateProfileRuntime(state: {profiles: Map<string, object>}, profile: {name: string}) {
      const runtime = state.profiles.get(profile.name) ?? {profile, running: null};
      state.profiles.set(profile.name, runtime); return runtime;
    },
    getProfileLifecycle(runtime: object) {
      let actor = actors.get(runtime); if (!actor) { actor = {controller: new AbortController()}; actors.set(runtime, actor); } return actor;
    },
  };
});
vi.mock("../pw-ai-module.js", () => ({ getPwAiModule: async () => ({ closePlaywrightBrowserConnection: mocks.closePw }) }));
import { resolveBrowserConfig, resolveProfile } from "../config.js";
import { getOrCreateProfileRuntime } from "../server-context.lifecycle.js";
import type { BrowserServerState } from "../server-context.types.js";
import { ensureHubBrowserForProfile } from "./profile-lifecycle.js";
import { getBrowserProfileCapabilities } from "../profile-capabilities.js";

const hub = { connection: "office", browserId: "12345678-1234-4234-8234-123456789abc", agent: "worker" };
function fixture() {
  const resolved = resolveBrowserConfig({ hubConnections: { office: { origin: "https://hub.example", fingerprintEnv: "TEST_HUB_PROFILE_FINGERPRINT" } }, profiles: { remote: { driver: "hub", hub } } });
  const profile = resolveProfile(resolved, "remote")!;
  const state: BrowserServerState = { port: 18791, resolved, profiles: new Map() };
  getOrCreateProfileRuntime(state, profile);
  let retired = false;
  const close = vi.fn(async () => { retired = true; });
  const access = { ownership: "hub" as const, cdpUrl: "hub+cdp://synthetic-lease", tabs: () => [], close,
    client: { get connected() { return !retired; }, assertCurrent: vi.fn(), capture: vi.fn(), openTransport: vi.fn(),
      status: async () => ({ ready: true, generation: 1, identity: null, allowLegacyAuth: false }) } };
  mocks.connect.mockResolvedValue(access);
  return { state, profile, access, close };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TEST_HUB_PROFILE_FINGERPRINT", "synthetic-fingerprint");
});

it("resolves a listener-free remote profile and preserves existing engine capabilities", () => {
  const f = fixture();
  expect(f.profile).toMatchObject({ driver: "hub", cdpPort: 0, cdpIsLoopback: false, attachOnly: true, hub });
  expect(f.profile.cdpUrl.startsWith("hub+cdp:")).toBe(true);
  expect(getBrowserProfileCapabilities(f.profile)).toMatchObject({ mode: "remote-hub", isRemote: true,
    browserFilesystemLocal: false, usesPersistentPlaywright: true, supportsReset: false });
});

it("authenticates once per profile and exposes its exact prepared endpoint to normal callers", async () => {
  const f = fixture();
  const [first, second] = await Promise.all([ensureHubBrowserForProfile(f.state, f.profile), ensureHubBrowserForProfile(f.state, f.profile)]);
  expect(first).toBe(f.access); expect(second).toBe(first);
  expect(mocks.connect).toHaveBeenCalledOnce();
  expect(mocks.connect.mock.calls[0][0]).toEqual({ hubOrigin: "https://hub.example", browserId: hub.browserId,
    agent: hub.agent, fingerprint: "synthetic-fingerprint" });
  expect(f.state.extensionRelays?.get("remote")).toBe(f.access);
  expect(resolveProfile(f.state.resolved, "remote")?.cdpUrl).toBe(f.access.cdpUrl);
  expect(JSON.stringify(f.state.resolved)).not.toContain("synthetic-fingerprint");
  await f.access.close();
  expect(mocks.closePw).toHaveBeenCalledWith({ cdpUrl: f.access.cdpUrl });
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.state.extensionRelays?.has("remote")).toBe(false);
});

it("does not connect or allocate a listener when the actor credential is missing", async () => {
  const f = fixture(); vi.stubEnv("TEST_HUB_PROFILE_FINGERPRINT", "");
  await expect(ensureHubBrowserForProfile(f.state, f.profile)).rejects.toThrow("TEST_HUB_PROFILE_FINGERPRINT");
  expect(mocks.connect).not.toHaveBeenCalled();
});

it("retires a late authenticated connection when its profile changed during authentication", async () => {
  const f = fixture();
  mocks.connect.mockImplementation(async () => {
    f.state.resolved.profiles.remote = { driver: "hub", hub: { ...hub, agent: "other-agent" } };
    return f.access;
  });
  await expect(ensureHubBrowserForProfile(f.state, f.profile)).rejects.toThrow("superseded");
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.state.extensionRelays?.has("remote")).toBe(false);
});

it("resolves authenticated Hub profiles without allocating a listener or embedding credentials", () => {
  const hub = { connection: "office", browserId: "12345678-1234-4234-8234-123456789abc", agent: "worker" };
  const resolved = resolveBrowserConfig({ hubConnections: { office: { origin: "https://hub.example", fingerprintEnv: "HUB_MACHINE_FINGERPRINT" } }, profiles: { hubwork: { driver: "hub", hub } } });
  const profile = resolveProfile(resolved, "hubwork");
  expect(profile).toMatchObject({ driver: "hub", hub, cdpPort: 0, cdpHost: "", cdpIsLoopback: false, attachOnly: true });
  expect(profile?.cdpUrl).toBe("hub+cdp://unprepared-hubwork");
  expect(resolved.extensionRelayPorts.hubwork).toBeUndefined();
});

it("rejects invalid Hub actor settings and incompatible engines before authentication", () => {
  const hub = { connection: "office", browserId: "12345678-1234-4234-8234-123456789abc", agent: "worker" };
  for (const invalid of [{ ...hub, browserId: "invalid" }, { ...hub, agent: "" }]) {
    expect(() => resolveProfile(resolveBrowserConfig({ hubConnections: { office: { origin: "https://hub.example", fingerprintEnv: "HUB_MACHINE_FINGERPRINT" } }, profiles: { work: { driver: "hub", hub: invalid } } }), "work")).toThrow("invalid actor");
  }
  expect(() => resolveProfile(resolveBrowserConfig({ hubConnections: { office: { origin: "https://hub.example", fingerprintEnv: "HUB_MACHINE_FINGERPRINT" } }, profiles: { work: { driver: "hub", hub, engine: "lightpanda" } } }), "work")).toThrow("Chromium");
});
