import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { Browser, ConnectOverCDPTransport } from "playwright-core";
import { connectBrowser } from "./pw-session-connection.js";
import { connectRelayBrowser } from "./extension-relay/owner-playwright.js";
import { cachedByCdpUrl, connectingByCdpUrl } from "./pw-session-contracts.js";
import { registerPreparedRelayCdpAccess, type HubBrowserAccess } from "./extension-relay/relay-access.js";

const mocks = vi.hoisted(() => ({ check: vi.fn(), discovery: vi.fn(), transport: vi.fn() }));
vi.mock("./cdp.helpers.js", async (original) => ({ ...await original<object>(), assertCdpEndpointAllowed: mocks.check }));
vi.mock("./chrome.js", () => ({ getChromeWebSocketEndpoint: mocks.discovery }));
vi.mock("./pw-session-cdp-transport.js", () => ({ connectOverCdpTransport: mocks.transport, UnresponsiveCdpTargetError: class extends Error {} }));
vi.mock("./pw-session-webauthn.js", () => ({ isHeadlessChromium: async () => false, guardHeadlessContexts: vi.fn(), refuseHeadlessPasskeyDialogs: vi.fn() }));
vi.mock("./engines/registry.js", () => ({ resolveBrowserEngine: () => ({ descriptor: { id: "chromium", sessionScope: "browser" } }) }));

function browser() {
  const value = Object.assign(new EventEmitter(), { contexts: () => [], close: vi.fn(async () => {}), isConnected: () => true });
  return value as unknown as Browser;
}
function registered(url: string) {
  let current = true;
  const wire: ConnectOverCDPTransport = { send() {}, close() {} };
  const access: HubBrowserAccess = { ownership: "hub", tabs: () => [], close: async () => {}, client: {
    connected: true, assertCurrent() { if (!current) throw new Error("Revoked"); },
    status: vi.fn(), capture: vi.fn(), openTransport: vi.fn(async () => wire),
  } };
  const unregister = registerPreparedRelayCdpAccess(url, access);
  return { access, wire, unregister, revoke() { current = false; } };
}
afterEach(() => { cachedByCdpUrl.clear(); connectingByCdpUrl.clear(); vi.clearAllMocks(); });

it("connects authenticated prepared access through the original Playwright transport before any endpoint policy/discovery", async () => {
  const url = "hub+cdp://prepared"; const resource = registered(url); const value = browser();
  mocks.transport.mockResolvedValue(value);
  const fetch = vi.spyOn(globalThis, "fetch");
  try {
    expect((await connectBrowser(url)).browser).toBe(value);
    expect(mocks.transport).toHaveBeenCalledWith(url, { timeout: 5000, headers: {}, preparedTransport: resource.wire });
    expect((await connectBrowser(url)).browser).toBe(value);
    expect(mocks.transport).toHaveBeenCalledTimes(1);
    expect(mocks.check).not.toHaveBeenCalled(); expect(mocks.discovery).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  } finally { resource.unregister(); fetch.mockRestore(); }
});

it("rejects absent or revoked Hub endpoints before cached access or network fallback", async () => {
  const url = "hub+cdp://revoked"; const resource = registered(url); const value = browser();
  mocks.transport.mockResolvedValue(value);
  await connectBrowser(url); resource.revoke();
  await expect(connectBrowser(url)).rejects.toThrow("Revoked");
  expect(value.close).toHaveBeenCalledTimes(1);
  expect(cachedByCdpUrl.has(url)).toBe(false);
  resource.unregister();
  await expect(connectBrowser(url)).rejects.toThrow("no longer registered");
  expect(mocks.check).not.toHaveBeenCalled(); expect(mocks.discovery).not.toHaveBeenCalled();
});

it("does not reuse a cached browser after registry replacement", async () => {
  const url = "hub+cdp://replace"; const old = registered(url); const first = browser(); const second = browser();
  mocks.transport.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  await connectBrowser(url); const fresh = registered(url);
  expect((await connectBrowser(url)).browser).toBe(second);
  expect(first.close).toHaveBeenCalledTimes(1);
  old.unregister(); fresh.unregister();
});

it.each(["https://chrome.example", "http://127.0.0.1:9222"])("keeps ordinary CDP endpoint checks and discovery for %s", async (url) => {
  const value = browser(); mocks.transport.mockResolvedValue(value); mocks.check.mockResolvedValue(undefined);
  mocks.discovery.mockResolvedValue({ url: "wss://chrome.example/devtools/browser/test" });
  await connectBrowser(url);
  expect(mocks.check).toHaveBeenCalledWith(url, undefined);
  expect(mocks.discovery).toHaveBeenCalled();
});


it("closes a captured operation connection when its registered identity is replaced", async () => {
  const url = "hub+cdp://captured"; const resource = registered(url); const value = browser();
  const reference = { resolve: vi.fn(async () => "native-7"), openTransport: vi.fn(async () => resource.wire), release: vi.fn(async () => {}) };
  mocks.transport.mockResolvedValue(value);
  expect(await connectRelayBrowser(resource.access, url, reference)).toBe(value);
  const replacement = registered(url);
  await expect(connectRelayBrowser(resource.access, url, reference)).rejects.toThrow("superseded");
  expect(value.close).toHaveBeenCalledTimes(1);
  resource.unregister(); replacement.unregister();
});
