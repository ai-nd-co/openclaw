import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionToRelayMessage, RelayCommandBody } from "../extension-relay/relay-protocol.js";
import type { connectHubAgent } from "./agent-client.js";
const native = vi.hoisted(() => ({ command: vi.fn(), connect: vi.fn(), close: vi.fn() }));
vi.mock("./agent-client.js", () => ({ connectHubAgent: native.connect }));
import { OpenClawSchemaShape } from "../../../../../src/config/zod-schema.root-shape.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveBrowserConfig } from "../config.js";
import { createBrowserRouteContext } from "../server-context.js";
import { createBrowserRouteDispatcher } from "../routes/dispatcher.js";
import type { BrowserServerState } from "../server-context.types.js";

let directory: string | undefined;
afterEach(async () => { clearRuntimeConfigSnapshot(); vi.unstubAllEnvs(); vi.restoreAllMocks(); if (directory) await fs.rm(directory, { recursive: true, force: true }); directory = undefined; });

it("creates a normal profile through the real service and uses original Playwright through its authenticated prepared resource", async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-hub-profile-integration-"));
  const configPath = path.join(directory, "openclaw.json");
  vi.stubEnv("OPENCLAW_STATE_DIR", directory);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("TEST_HUB_PROFILE_FINGERPRINT", "synthetic-fingerprint");
  const config = { browser: { hubConnections: { office: { origin: "https://hub.example", fingerprintEnv: "TEST_HUB_PROFILE_FINGERPRINT" } } } };
  expect(OpenClawSchemaShape.browser.safeParse(config.browser).success).toBe(true);
  await fs.writeFile(configPath, JSON.stringify(config));
  setRuntimeConfigSnapshot(config, config);
  let hooks: Parameters<typeof connectHubAgent>[0];
  let closed = false;
  const emit = (event: ExtensionToRelayMessage) => hooks.onEvent?.(event);
  native.close.mockImplementation(() => { closed = true; hooks.onClose?.(new Error("Synthetic native close")); });
  native.command.mockImplementation(async (body: RelayCommandBody) => {
    if (body.type === "attach") return { targetId: "native-target-7" };
    if (body.type !== "cdp") return {};
    if (body.method === "Target.getTargetInfo") return { targetInfo: { targetId: "native-target-7", type: "page", title: "Task page", url: "https://8.8.8.8/" } };
    if (body.method === "Page.getFrameTree") return { frameTree: { frame: { id: "native-target-7", loaderId: "doc-1", url: "https://8.8.8.8/", securityOrigin: "https://8.8.8.8", mimeType: "text/html" } } };
    if (body.method === "Runtime.enable") emit({ type: "cdpEvent", tabId: 7, method: "Runtime.executionContextCreated", params: { context: { id: 1, uniqueId: "test-main", origin: "https://8.8.8.8", name: "", auxData: { isDefault: true, frameId: "native-target-7" } } } });
    if (body.method === "Page.createIsolatedWorld") {
      emit({ type: "cdpEvent", tabId: 7, method: "Runtime.executionContextCreated", params: { context: { id: 2, uniqueId: "test-utility", origin: "https://8.8.8.8", name: body.params?.worldName, auxData: { isDefault: false, frameId: "native-target-7" } } } });
      return { executionContextId: 2 };
    }
    return {};
  });
  native.connect.mockImplementation(async (options: Parameters<typeof connectHubAgent>[0]) => {
    hooks = options;
    emit({ type: "hello", browserVersion: "Chrome/146.0.0.0", userAgent: "synthetic", extensionVersion: "test", tabs: [{ tabId: 7, url: "https://8.8.8.8/", title: "Task page", active: true }] });
    return { command: native.command, close: native.close, get closed() { return closed; } };
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network discovery is permitted in this test"));
  const state: BrowserServerState = { port: 18791, resolved: resolveBrowserConfig(config.browser, config), profiles: new Map() };
  const routes = createBrowserRouteDispatcher(createBrowserRouteContext({ getState: () => state }));
  const rejected = await routes.dispatch({ method: "POST", path: "/profiles/create", body: {
    name: "injected", driver: "hub", hubConnection: "office", hubBrowserId: "12345678-1234-4234-8234-123456789abc", hubAgent: "worker",
    hubOrigin: "https://attacker.example", hubFingerprintEnv: "UNRELATED_HOST_SECRET",
  } });
  expect(rejected.status).toBe(400);
  expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(config);
  expect(native.connect).not.toHaveBeenCalled();
  const created = await routes.dispatch({ method: "POST", path: "/profiles/create", body: {
    name: "work", driver: "hub", hubConnection: "office", hubBrowserId: "12345678-1234-4234-8234-123456789abc", hubAgent: "worker",
  } });
  expect(created.status).toBe(200);
  const persisted = JSON.parse(await fs.readFile(configPath, "utf8"));
  expect(persisted.browser.profiles.work).toMatchObject({ driver: "hub", hub: { connection: "office", agent: "worker" } });
  expect(JSON.stringify(persisted)).not.toContain("synthetic-fingerprint");
  try {
    const tabs = await routes.dispatch({ method: "GET", path: "/tabs", query: { profile: "work" } });
    expect(tabs.status, JSON.stringify(tabs.body)).toBe(200);
    expect(tabs.body).toMatchObject({ running: true, tabs: [{ targetId: "native-target-7", title: "Task page", webExtensionTabId: 7 }] });
    expect(native.connect).toHaveBeenCalledOnce();
    expect(native.connect.mock.calls[0][0]).toMatchObject({ hubOrigin: "https://hub.example", fingerprint: "synthetic-fingerprint", agent: "worker" });
    expect(state.extensionRelays?.get("work")?.ownership).toBe("hub");
    expect(fetchSpy).not.toHaveBeenCalled();
    const stopped = await routes.dispatch({ method: "POST", path: "/stop", query: { profile: "work" } });
    expect(stopped.status).toBe(200);
    expect(state.extensionRelays?.has("work")).toBe(false);
    expect(native.close).toHaveBeenCalledOnce();
  } finally {
    await state.extensionRelays?.get("work")?.close();
  }
}, 20_000);


it("validates owner connection references and rejects embedded profile credentials in the actual schema", () => {
  const hub = { connection: "office", browserId: "12345678-1234-4234-8234-123456789abc", agent: "worker" };
  const hubConnections = { office: { origin: "https://hub.example", fingerprintEnv: "TEST_HUB_PROFILE_FINGERPRINT" } };
  expect(OpenClawSchemaShape.browser.safeParse({ hubConnections, profiles: { work: { driver: "hub", hub } } }).success).toBe(true);
  expect(OpenClawSchemaShape.browser.safeParse({ hubConnections, profiles: { work: { driver: "hub", hub: { ...hub, connection: "missing" } } } }).success).toBe(false);
  expect(OpenClawSchemaShape.browser.safeParse({ hubConnections, profiles: { work: { driver: "hub", hub: { ...hub, origin: "https://attacker.example", fingerprintEnv: "UNRELATED_HOST_SECRET" } } } }).success).toBe(false);
});
