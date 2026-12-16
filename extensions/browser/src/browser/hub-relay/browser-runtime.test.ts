import { expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  assertCurrent: vi.fn(),
  closeNative: vi.fn(),
  capture: vi.fn(),
  connect: vi.fn(),
  closeOperation: vi.fn(),
  navigate: vi.fn(),
  closeEngine: vi.fn(),
}));
vi.mock("../pw-ai.js", () => ({ pwAi: {
  navigateViaPlaywright: mocks.navigate,
  closePlaywrightBrowserConnection: mocks.closeEngine,
} }));
vi.mock("../extension-relay/owner-playwright.js", () => ({ closeRelayOperationConnection: mocks.closeOperation }));
vi.mock("./browser-access.js", () => ({ connectHubBrowserAccess: mocks.connect }));
import { pwAi } from "../pw-ai.js";
import { createHubBrowserRuntime } from "./browser-runtime.js";
const options = { hubOrigin: "https://hub.example", browserId: "synthetic", fingerprint: "synthetic", agent: "test" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.events.length = 0;
  mocks.closeEngine.mockImplementation(async () => { mocks.events.push("engine"); });
  mocks.closeOperation.mockImplementation(async () => { mocks.events.push("operation"); });
  mocks.closeNative.mockImplementation(async () => { mocks.events.push("native"); });
  mocks.connect.mockResolvedValue({ cdpUrl: "hub+cdp://synthetic", tabs: () => [{ id: "native-7" }],
    client: { assertCurrent: mocks.assertCurrent, capture: mocks.capture }, close: mocks.closeNative });
});

it("exposes the exact original engine object and preserves original call options", async () => {
  const runtime = await createHubBrowserRuntime(options);
  expect(runtime.actions).toBe(pwAi);
  const input = { cdpUrl: runtime.cdpUrl, targetId: "native-7", url: "https://example.com", timeoutMs: 400 };
  await runtime.actions.navigateViaPlaywright(input);
  expect(mocks.navigate).toHaveBeenCalledWith(input);
  expect(mocks.navigate.mock.calls[0][0]).toBe(input);
  expect(runtime.tabs()).toEqual([{ id: "native-7" }]);
  await runtime.close();
  expect(mocks.closeEngine).toHaveBeenCalledWith({ cdpUrl: runtime.cdpUrl });
  expect(mocks.events).toEqual(["engine", "native"]);
});

it("closes captured engine connections before native teardown exactly once", async () => {
  const reference = { resolve: vi.fn(), release: vi.fn(), openTransport: vi.fn() };
  mocks.capture.mockResolvedValue(reference);
  const runtime = await createHubBrowserRuntime(options);
  expect(await runtime.capture("native-7")).toBe(reference);
  await Promise.all([runtime.close(), runtime.close()]);
  expect(mocks.closeOperation).toHaveBeenCalledWith(reference);
  expect(mocks.events).toEqual(["engine", "operation", "native"]);
  expect(mocks.closeNative).toHaveBeenCalledOnce();
  expect(() => runtime.tabs()).toThrow("closing");
});

it("always retires native access when engine cleanup fails", async () => {
  mocks.closeEngine.mockRejectedValue(new Error("Engine cleanup failed"));
  const runtime = await createHubBrowserRuntime(options);
  await expect(runtime.close()).rejects.toThrow("Engine cleanup failed");
  expect(mocks.closeNative).toHaveBeenCalledOnce();
});

it("releases connected native access when identity is already retired", async () => {
  mocks.assertCurrent.mockImplementation(() => { throw new Error("Lease retired"); });
  await expect(createHubBrowserRuntime(options)).rejects.toThrow("Lease retired");
  expect(mocks.closeNative).toHaveBeenCalledOnce();
});

it("does not create an engine connection when authentication fails", async () => {
  mocks.connect.mockRejectedValue(new Error("Actor denied"));
  await expect(createHubBrowserRuntime(options)).rejects.toThrow("Actor denied");
  expect(mocks.closeEngine).not.toHaveBeenCalled();
});

it("supplies remote upload transport context without replacing original action options", async () => {
  const runtime = await createHubBrowserRuntime(options);
  expect(runtime.operationOptions).toEqual({ cdpUrl: runtime.cdpUrl, ssrfPolicy: {},
    browserFilesystemLocal: false, uploadPathsFallbackOnPayloadLimit: false });
  expect(Object.isFrozen(runtime.operationOptions)).toBe(true);
  const input = { targetId: "native-7", paths: ["/synthetic/file.txt"], inputRef: "e1", timeoutMs: 400 };
  const prepared = runtime.options(input);
  expect(prepared).toEqual({ ...input, ...runtime.operationOptions });
  expect(input).not.toHaveProperty("cdpUrl");
  expect(runtime.actions).toBe(pwAi);
  await runtime.close();
  expect(() => runtime.options(input)).toThrow("closing");
});

it("keeps the constructor policy and prevents action input overriding remote context", async () => {
  const policy = { hostnameAllowlist: ["example.com"] };
  const runtime = await createHubBrowserRuntime(options, () => {}, { ssrfPolicy: policy });
  const prepared = runtime.options({ cdpUrl: "http://attacker.example", ssrfPolicy: { allowPrivateNetwork: true },
    browserFilesystemLocal: true, uploadPathsFallbackOnPayloadLimit: true, targetId: "native-7" });
  expect(prepared.cdpUrl).toBe(runtime.cdpUrl);
  expect(prepared.ssrfPolicy).toBe(policy);
  expect(prepared.browserFilesystemLocal).toBe(false);
  expect(prepared.uploadPathsFallbackOnPayloadLimit).toBe(false);
  expect(prepared.targetId).toBe("native-7");
  await runtime.close();
});
