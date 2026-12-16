import { expect, it, vi } from "vitest";
import type { ExtensionToRelayMessage, RelayCommandBody } from "../extension-relay/relay-protocol.js";
import type { connectHubAgent } from "./agent-client.js";
import { connectHubCdpAdapter } from "./cdp-adapter.js";

const options = { hubOrigin: "https://hub.example", browserId: "synthetic", fingerprint: "synthetic", agent: "test" };
const hello: ExtensionToRelayMessage = { type: "hello", userAgent: "Chrome/test", browserVersion: "Chrome/test",
  extensionVersion: "test", tabs: [{ tabId: 7, url: "https://example.com", title: "Test", active: true }] };

async function fixture() {
  let hooks: Parameters<typeof connectHubAgent>[0];
  let closed = false;
  const calls: RelayCommandBody[] = [];
  const command = vi.fn(async (body: RelayCommandBody) => {
    calls.push(body);
    if (body.type === "attach") return { targetId: "native-7" };
    return { echoed: body.type === "cdp" ? body.method : body.type };
  });
  const close = vi.fn(() => { closed = true; hooks.onClose?.(new Error("Native connection lost")); });
  const adapter = await connectHubCdpAdapter(options, async (value) => {
    hooks = value;
    // Exercise hello arriving synchronously before the SDK promise resolves.
    hooks.onEvent?.(hello);
    return { command, close, get closed() { return closed; } };
  });
  return { adapter, calls, command, close, lose: () => hooks.onClose?.(new Error("Idle connection lost")) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it("uses the original bridge for target identity, logical sessions and native CDP", async () => {
  const { adapter, calls } = await fixture();
  const transport = adapter.openTransport();
  transport.send({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
  await settle();
  const messages: Array<{ id?: number; method?: string; result?: unknown; params?: { sessionId: string; targetInfo: { targetId: string } } }> = [];
  transport.onmessage = (message) => messages.push(message as (typeof messages)[number]);
  const attached = messages.find((message) => message.method === "Target.attachedToTarget");
  expect(attached?.params?.targetInfo.targetId).toBe("native-7");
  expect(messages.find((message) => message.id === 1)?.result).toEqual({});
  transport.send({ id: 2, sessionId: attached!.params!.sessionId, method: "Page.getFrameTree" });
  await settle();
  expect(calls).toContainEqual({ type: "cdp", tabId: 7, method: "Page.getFrameTree", params: undefined });
  expect(calls.every((call) => !("seq" in call))).toBe(true);
  expect(messages.find((message) => message.id === 2)?.result).toEqual({ echoed: "Page.getFrameTree" });
  await adapter.close();
});

it("detaches native sessions while the SDK is still live before closing it", async () => {
  const { adapter, calls, close } = await fixture();
  const transport = adapter.openTransport();
  transport.send({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true } });
  await settle();
  await adapter.close();
  expect(calls).toContainEqual({ type: "detach", tabId: 7 });
  expect(close).toHaveBeenCalledTimes(1);
  expect(() => adapter.openTransport()).toThrow("unavailable");
});

it("closes an idle CDP connection immediately on SDK loss and never retries", async () => {
  const { adapter, lose, command } = await fixture();
  const transport = adapter.openTransport();
  const closed = vi.fn();
  transport.onclose = closed;
  lose();
  expect(closed).toHaveBeenCalledTimes(1);
  expect(adapter.bridge.extensionConnected).toBe(false);
  expect(() => transport.send({ id: 1, method: "Browser.getVersion" })).toThrow("closed");
  expect(command).not.toHaveBeenCalled();
  await adapter.close();
});

it("buffers closure until the prepared transport consumer installs its callback", async () => {
  const { adapter, lose } = await fixture();
  const transport = adapter.openTransport();
  lose();
  const closed = vi.fn();
  transport.onclose = closed;
  expect(closed).toHaveBeenCalledTimes(1);
  await adapter.close();
});

it("fails connection when SDK closes before inventory without inventing hello", async () => {
  await expect(connectHubCdpAdapter(options, async (hooks) => {
    hooks.onClose?.(new Error("Connection lost"));
    return { closed: true, close() {}, command: vi.fn() };
  })).rejects.toThrow("ended during connection");
});

it("uses the real SDK envelope and propagates an idle WebSocket loss", async () => {
  const browserId = "11111111-1111-4111-8111-111111111111";
  const sessionId = "22222222-2222-4222-8222-222222222222";
  let socket: Socket;
  const sent: Array<Record<string, unknown>> = [];
  class Socket extends EventTarget {
    protocol = "agent-hub.browser.v1";
    readyState = 1;
    bufferedAmount = 0;
    constructor() {
      super(); socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    receive(frame: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
    send(raw: string) {
      const frame = JSON.parse(raw) as Record<string, unknown>;
      sent.push(frame);
      queueMicrotask(() => {
        if (frame.type === "authenticate") {
          this.receive({ v: 1, type: "ready", browserId, sessionId, epoch: 1, grantVersion: 1 });
          this.receive({ v: 1, type: "event", browserId, sessionId, epoch: 1, eventSeq: 1, frame: hello });
        } else {
          this.receive({ v: 1, type: "result", browserId, sessionId, epoch: 1, commandId: frame.commandId,
            result: { targetId: "native-7" } });
        }
      });
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  }
  const adapter = await connectHubCdpAdapter({ ...options, browserId,
    fetchImpl: async () => new Response(JSON.stringify({ ticket: "x".repeat(43), expiresAt: Date.now() + 5000,
      sessionId, relayUrl: "wss://relay.example/browser/hub/agent" })),
    WebSocketImpl: Socket as unknown as typeof WebSocket,
  });
  const transport = adapter.openTransport();
  transport.send({ id: 90, method: "Target.setAutoAttach", params: { autoAttach: true } });
  await settle();
  const command = sent.find((frame) => frame.type === "command");
  expect(command?.commandId).toMatch(/^[a-f0-9-]{36}$/);
  expect(command?.params).toEqual({ type: "attach", tabId: 7 });
  const closed = vi.fn();
  transport.onclose = closed;
  socket!.close();
  expect(closed).toHaveBeenCalledTimes(1);
  await adapter.close();
});
