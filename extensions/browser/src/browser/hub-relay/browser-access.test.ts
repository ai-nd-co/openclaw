import { expect, it, vi } from "vitest";
import { ExtensionRelayBridge } from "../extension-relay/relay-bridge.js";
import { getBorrowedRelayCdpAccess } from "../extension-relay/relay-access.js";
import { registerHubBrowserAccess } from "./browser-access.js";

async function fixture(url = "hub+cdp://synthetic") {
  const bridge = new ExtensionRelayBridge();
  const socket = bridge.attachExtensionSocket({ send(raw) {
    const command = JSON.parse(raw);
    if (command.type === "attach") queueMicrotask(() => socket.onMessage(JSON.stringify({
      type: "result", seq: command.seq, result: { targetId: "native-7" },
    })));
  }, close: vi.fn() });
  socket.onMessage(JSON.stringify({ type: "hello", userAgent: "Chrome/test", browserVersion: "Chrome/test",
    extensionVersion: "test", tabs: [{ tabId: 7, url: "https://example.com", title: "Test", active: true }] }));
  const bootstrap = bridge.attachCdpClientSocket({ send: vi.fn(), close: vi.fn() });
  bootstrap.onMessage(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  let retired = false;
  const send = vi.fn();
  const closeTransport = vi.fn();
  const close = vi.fn(async () => { retired = true; socket.onClose(); bridge.dispose(); });
  const adapter = { bridge, get closed() { return retired; }, openTransport: () => ({ send, close: closeTransport, armDownloadCapture: vi.fn(async () => async () => {}) }), close };
  const access = registerHubBrowserAccess(url, adapter, () => {});
  return { url, bridge, socket, access, send, close, closeTransport };
}

it("registers Hub access without local credentials and fences stale inventory after replacement", async () => {
  const first = await fixture();
  expect(getBorrowedRelayCdpAccess(first.url)).toBe(first.access);
  expect(first.access).not.toHaveProperty("port");
  expect(first.access.tabs()).toMatchObject([{ id: "native-7", tabId: 7 }]);
  first.access.tabs()[0].title = "caller mutation";
  expect(first.access.tabs()[0].title).toBe("Test");
  expect(await first.access.client.status()).toMatchObject({ ready: true, generation: 1 });
  const transport = await first.access.client.openTransport();
  const second = await fixture(first.url);
  await expect(first.access.client.status()).rejects.toThrow("no longer current");
  expect(() => transport.send({ id: 1, method: "Target.getTargets" })).toThrow("no longer current");
  await first.access.close();
  expect(getBorrowedRelayCdpAccess(first.url)).toBe(second.access);
  await second.access.close();
  expect(getBorrowedRelayCdpAccess(first.url)).toBeUndefined();
});

it("captures the exact tab instance and releases operation transports", async () => {
  const f = await fixture();
  const reference = await f.access.client.capture("native-7");
  const transport = await reference.openTransport();
  expect(await reference.resolve()).toBe("native-7");
  f.socket.onMessage(JSON.stringify({ type: "tabs", tabs: [] }));
  await expect(reference.resolve()).rejects.toThrow("target is no longer current");
  expect(() => transport.send({ id: 2, method: "Target.getTargets" })).toThrow("target is no longer current");
  await reference.release();
  expect(f.closeTransport).toHaveBeenCalledOnce();
  await f.access.close();
});

it("retires outstanding references and resources exactly once", async () => {
  const f = await fixture();
  const reference = await f.access.client.capture("native-7");
  await reference.openTransport();
  await Promise.all([f.access.close(), f.access.close()]);
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.closeTransport).toHaveBeenCalledOnce();
  await expect(reference.resolve()).rejects.toThrow();
});

it("allows only client-local cleanup on a captured transport after profile cancellation", async () => {
  const bridge = new ExtensionRelayBridge();
  const socket = bridge.attachExtensionSocket({ send: vi.fn(), close: vi.fn() });
  socket.onMessage(JSON.stringify({ type: "hello", userAgent: "Chrome/test", browserVersion: "Chrome/test",
    extensionVersion: "test", tabs: [] }));
  let current = true;
  const send = vi.fn();
  const adapter = { bridge, closed: false, openTransport: () => ({ send, close: vi.fn(), armDownloadCapture: vi.fn(async () => async () => {}) }), close: vi.fn(async () => { bridge.dispose(); }) };
  const access = registerHubBrowserAccess("hub+cdp://cleanup-test", adapter, () => { if (!current) throw new Error("Profile canceled"); });
  const transport = await access.client.openTransport();
  current = false;
  transport.send({ id: 1, method: "Target.detachFromTarget", params: { sessionId: "this-client-session" } });
  transport.send({ id: 2, method: "Browser.close" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(() => transport.send({ id: 3, method: "Runtime.evaluate", params: { expression: "effect()" } })).toThrow("Profile canceled");
  expect(() => transport.send({ id: 4, method: "Target.createTarget", params: { url: "https://example.com" } })).toThrow("Profile canceled");
  await expect(access.client.openTransport()).rejects.toThrow("Profile canceled");
  await access.close();
  expect(() => transport.send({ id: 5, method: "Browser.close" })).toThrow("no longer current");
});

it("aborts and releases a download arm that outlives its profile", async () => {
  const bridge = new ExtensionRelayBridge();
  const socket = bridge.attachExtensionSocket({ send: vi.fn(), close: vi.fn() });
  socket.onMessage(JSON.stringify({ type: "hello", userAgent: "Chrome/test", browserVersion: "Chrome/test", extensionVersion: "test", tabs: [] }));
  let current = true;
  let complete!: (release: () => Promise<void>) => void;
  let ownedSignal!: AbortSignal;
  let report: ((error: Error) => void) | undefined;
  const armDownloadCapture = vi.fn(async (_id: string, signal: AbortSignal, onError?: (error: Error) => void) => {
    report = onError; ownedSignal = signal; return await new Promise<() => Promise<void>>((resolve) => { complete = resolve; });
  });
  const adapter = { bridge, closed: false, openTransport: () => ({ send: vi.fn(), close: vi.fn(), armDownloadCapture }), close: vi.fn(async () => { bridge.dispose(); }) };
  const access = registerHubBrowserAccess("hub+cdp://download-test", adapter, () => { if (!current) throw new Error("Profile canceled"); });
  // The prepared wire retains its optional native download capability.
  const transport = await access.client.openTransport() as ReturnType<typeof adapter.openTransport>;
  const onError = vi.fn();
  const arming = transport.armDownloadCapture("native-target", new AbortController().signal, onError);
  const currentError = new Error("Current native failure");
  report?.(currentError);
  expect(onError).toHaveBeenCalledWith(currentError);
  current = false;
  report?.(new Error("Retired native failure"));
  expect(onError).toHaveBeenCalledOnce();
  const release = vi.fn(async () => {});
  complete(release);
  await expect(arming).rejects.toThrow("Profile canceled");
  expect(ownedSignal.aborted).toBe(true);
  expect(release).toHaveBeenCalledOnce();
  await expect(transport.armDownloadCapture("native-target", new AbortController().signal)).rejects.toThrow("Profile canceled");
  expect(armDownloadCapture).toHaveBeenCalledOnce();
  await access.close();
});
