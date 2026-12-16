import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as chromeModule from "./chrome.js";
import { pwAi } from "./pw-ai.js";
import { makeTargetBrowser } from "./pw-session.browser.test-support.js";
import { forceDisconnectPlaywrightForTarget } from "./pw-session.js";

const { closePlaywrightBrowserConnection, listPagesViaPlaywright } = pwAi;

const wsMockState = vi.hoisted(() => ({
  constructorUrls: [] as string[],
  constructorOptions: [] as Array<{ agent?: unknown } | undefined>,
}));

vi.mock("openclaw/plugin-sdk/websocket-runtime", () => {
  class MockWebSocket {
    static OPEN = 1;

    readyState = 0;
    private readonly handlers = new Map<string, (error?: Error) => void>();

    constructor(url: string, options?: { agent?: unknown }) {
      wsMockState.constructorUrls.push(url);
      wsMockState.constructorOptions.push(options);
      setTimeout(() => {
        this.handlers.get("error")?.(new Error("test socket should not open"));
      }, 0);
    }

    on(event: string, handler: (error?: Error) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      if (this.readyState === 3) {
        return;
      }
      this.readyState = 3;
      this.handlers.get("close")?.();
    }

    send() {}
  }

  return { WebSocket: MockWebSocket };
});

vi.mock(
  "./pw-session-cdp-transport.js",
  () => import("./pw-session-cdp-transport.test-support.js"),
);

const connectOverCdpSpy = vi.spyOn(chromium, "connectOverCDP");
const getChromeWebSocketEndpointSpy = vi.spyOn(chromeModule, "getChromeWebSocketEndpoint");

function installBrowserMock() {
  const { browser, browserClose, context, page } = makeTargetBrowser(
    "TARGET_1",
    "https://example.com",
    "target",
  );
  Object.assign(context, { browser: () => browser });

  connectOverCdpSpy.mockResolvedValue(browser);
  getChromeWebSocketEndpointSpy.mockResolvedValue({
    url: "ws://127.0.0.1:18792/devtools/browser/ROOT",
  });
  return { browserClose, page };
}

afterEach(async () => {
  connectOverCdpSpy.mockReset();
  getChromeWebSocketEndpointSpy.mockReset();
  wsMockState.constructorUrls = [];
  wsMockState.constructorOptions = [];
  await closePlaywrightBrowserConnection().catch(() => {});
});

const cdpUrl = "http://127.0.0.1:18792";
function targetResponse(host: string) {
  return new Response(
    JSON.stringify([
      { id: "TARGET_1", webSocketDebuggerUrl: `ws://${host}/devtools/page/TARGET_1` },
    ]),
  );
}
function discover(response: Response | Promise<Response>) {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockReturnValue(Promise.resolve(response));
  onTestFinished(() => {
    fetchSpy.mockRestore();
  });
  return fetchSpy;
}

describe("pw-session termination CDP SSRF guard", () => {
  it("still disconnects the cached adapter when termination discovery fails", async () => {
    const { browserClose, page } = installBrowserMock();
    await listPagesViaPlaywright({ cdpUrl });
    discover(targetResponse("127.0.0.1:18792")).mockRejectedValueOnce(
      new Error("discovery unavailable"),
    );
    await expect(
      forceDisconnectPlaywrightForTarget({ cdpUrl, page, targetId: "TARGET_1" }),
    ).resolves.toBeUndefined();
    expect(wsMockState.constructorUrls).toEqual([]);
    expect(browserClose).toHaveBeenCalledOnce();
  });

  it("does not terminate execution after its connection loses ownership during discovery", async () => {
    const { page } = installBrowserMock();
    await listPagesViaPlaywright({ cdpUrl });
    const discovery = createDeferred<Response>();
    const fetchSpy = discover(discovery.promise);
    onTestFinished(() => discovery.resolve(new Response("[]")));
    const termination = forceDisconnectPlaywrightForTarget({ cdpUrl, page, targetId: "TARGET_1" });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce());
    await closePlaywrightBrowserConnection({ cdpUrl });
    const replacement = installBrowserMock();
    await listPagesViaPlaywright({ cdpUrl });
    discovery.resolve(targetResponse("127.0.0.1:18792"));
    await termination;
    expect(wsMockState.constructorUrls).toEqual([]);
    expect(replacement.browserClose).not.toHaveBeenCalled();
  });

  it("blocks discovered target WebSocket URLs before best-effort termination opens a socket", async () => {
    const { browserClose, page } = installBrowserMock();
    const fetchSpy = discover(targetResponse("169.254.169.254"));
    const ssrfPolicy = { dangerouslyAllowPrivateNetwork: false };
    await listPagesViaPlaywright({ cdpUrl, ssrfPolicy });
    await forceDisconnectPlaywrightForTarget({ page, cdpUrl, targetId: "TARGET_1", ssrfPolicy });
    const fetchUrls = fetchSpy.mock.calls.map((call) => call[0]);
    expect(fetchUrls).toContain(`${cdpUrl}/json/list`);
    expect(fetchUrls).not.toContain("http://169.254.169.254/json/list");
    expect(wsMockState.constructorUrls).toEqual([]);
    expect(browserClose).toHaveBeenCalledTimes(1);
  });

  it("uses the discovered target lookup pin for best-effort termination sockets", async () => {
    const { page } = installBrowserMock();
    const lookup = vi.fn((_hostname: string, options: unknown, callback?: unknown) => {
      const cb = typeof options === "function" ? options : callback;
      if (typeof cb === "function") {
        cb(null, "127.0.0.1", 4);
      }
    });
    const assertAllowedSpy = vi
      .spyOn(await import("./cdp.helpers.js"), "assertCdpEndpointAllowed")
      .mockImplementation(async (url: string) =>
        url.includes("/devtools/page/")
          ? { hostname: "cdp-pinned.test", addresses: ["127.0.0.1"], lookup: lookup as never }
          : undefined,
      );
    onTestFinished(() => {
      assertAllowedSpy.mockRestore();
    });
    discover(targetResponse("cdp-pinned.test"));
    await listPagesViaPlaywright({ cdpUrl, ssrfPolicy: {} });
    await forceDisconnectPlaywrightForTarget({
      page,
      cdpUrl,
      targetId: "TARGET_1",
      ssrfPolicy: {},
    });
    expect(wsMockState.constructorUrls).toEqual(["ws://cdp-pinned.test/devtools/page/TARGET_1"]);
    expect(wsMockState.constructorOptions[0]?.agent).toBeDefined();
  });
});

describe("prepared execution cancellation", () => {
  async function preparedFixture() {
    const { registerPreparedRelayCdpAccess } = await import("./extension-relay/relay-access.js");
    const { cachedByCdpUrl } = await import("./pw-session-contracts.js");
    const { browser, browserClose, context, page } = makeTargetBrowser("TARGET_1", "https://example.com", "target");
    Object.assign(context, { browser: () => browser });
    const endpoint = "hub+cdp://cancel-test";
    cachedByCdpUrl.set(endpoint, { browser });
    let valid = true;
    let onAttached: (() => void) | undefined;
    const methods: string[] = [];
    const transport: import("playwright-core").ConnectOverCDPTransport = {
      send(message) {
        const command = message as { id: number; method: string; params?: { targetId?: string }; sessionId?: string };
        methods.push(command.method);
        if (command.method === "Target.attachToTarget") {
          expect(command.params?.targetId).toBe("TARGET_1");
          onAttached?.();
        }
        if (command.method === "Runtime.terminateExecution") expect(command.sessionId).toBe("logical-cancel");
        queueMicrotask(() => transport.onmessage?.({ id: command.id,
          result: command.method === "Target.attachToTarget" ? { sessionId: "logical-cancel" } : {} }));
      },
      close: vi.fn(async () => {}),
    };
    const assertCurrent = () => { if (!valid) throw new Error("Hub grant revoked"); };
    const reference = { resolve: vi.fn(async () => "TARGET_1"), release: vi.fn(async () => {}),
      openTransport: vi.fn(async () => transport) };
    const capture = vi.fn(async (_targetId: string, assertOperationCurrent?: () => void) => {
      assertCurrent(); assertOperationCurrent?.(); return reference;
    });
    const access = { ownership: "hub" as const, tabs: () => [], client: { get connected() { return valid; },
      assertCurrent, capture, openTransport: async () => transport,
      status: async () => ({ ready: true, identity: null, generation: 1, allowLegacyAuth: false }) }, close: async () => {} };
    const unregister = registerPreparedRelayCdpAccess(endpoint, access);
    onTestFinished(unregister);
    return { endpoint, page, browserClose, methods, transport, reference, capture,
      revokeAfterAttach() { onAttached = () => { valid = false; }; },
      changeTargetAfterAttach() { onAttached = () => { reference.resolve.mockResolvedValue("REPLACEMENT"); }; },
      unregister };
  }

  it("terminates the captured logical target without discovery and awaits transport/reference cleanup", async () => {
    const f = await preparedFixture();
    const fetchSpy = discover(new Response("[]"));
    await forceDisconnectPlaywrightForTarget({ cdpUrl: f.endpoint, page: f.page, targetId: "TARGET_1" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(wsMockState.constructorUrls).toEqual([]);
    expect(f.methods).toEqual(["Target.attachToTarget", "Runtime.terminateExecution", "Target.detachFromTarget"]);
    expect(f.transport.close).toHaveBeenCalledOnce();
    expect(f.reference.release).toHaveBeenCalledOnce();
    expect(f.browserClose).toHaveBeenCalledOnce();
  });

  it("does not terminate after live Hub grant revocation", async () => {
    const f = await preparedFixture(); f.revokeAfterAttach();
    await forceDisconnectPlaywrightForTarget({ cdpUrl: f.endpoint, page: f.page, targetId: "TARGET_1" });
    expect(f.methods).toEqual(["Target.attachToTarget"]);
    expect(f.transport.close).toHaveBeenCalledOnce();
    expect(f.reference.release).toHaveBeenCalledOnce();
  });

  it("does not terminate a replacement target", async () => {
    const f = await preparedFixture(); f.changeTargetAfterAttach();
    await forceDisconnectPlaywrightForTarget({ cdpUrl: f.endpoint, page: f.page, targetId: "TARGET_1" });
    expect(f.methods).toEqual(["Target.attachToTarget", "Target.detachFromTarget"]);
    expect(f.reference.release).toHaveBeenCalledOnce();
  });

  it("never falls back to discovery when virtual access was removed", async () => {
    const f = await preparedFixture(); f.unregister();
    const fetchSpy = discover(new Response("[]"));
    await forceDisconnectPlaywrightForTarget({ cdpUrl: f.endpoint, page: f.page, targetId: "TARGET_1" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(f.methods).toEqual([]);
  });
});
