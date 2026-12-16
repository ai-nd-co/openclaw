import { expect, it, vi } from "vitest";
import { connectHubAgent } from "./agent-client.js";
import { HUB_NATIVE_FRAME_MAX_BYTES, HUB_WIRE_BUFFER_MAX_BYTES } from "../../../chrome-extension/modules/hub-wire-limits.js";

const browserId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
class Socket extends EventTarget {
  static current: Socket;
  protocol = "agent-hub.browser.v1";
  readyState = 1;
  bufferedAmount = 0;
  commands: Array<Record<string, unknown>> = [];
  constructor() { super(); Socket.current = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
  receive(frame: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ v: 1, browserId, sessionId, epoch: 1, ...frame }) })); }
  send(raw: string) {
    const frame = JSON.parse(raw) as Record<string, unknown>;
    if (frame.type === "authenticate") queueMicrotask(() => this.receive({ type: "ready", grantVersion: 1 }));
    else {
      this.commands.push(frame);
      queueMicrotask(() => this.receive({ type: "result", commandId: frame.commandId, result: { data: "x".repeat(2 * 1024 * 1024) } }));
    }
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}
function connect(onEvent = vi.fn()) {
  return connectHubAgent({ hubOrigin: "https://hub.example", browserId, fingerprint: "synthetic", agent: "test", onEvent,
    fetchImpl: async () => new Response(JSON.stringify({ ticket: "x".repeat(43), expiresAt: Date.now() + 5000, sessionId, relayUrl: "wss://relay.example/browser/hub/agent" })),
    WebSocketImpl: Socket as unknown as typeof WebSocket,
  });
}
it("retains original wire capacity for large native arguments, responses and events", async () => {
  const events = vi.fn(); const client = await connect(events);
  try {
    const result = await client.command({ type: "cdp", tabId: 1, method: "Runtime.callFunctionOn", params: {
      functionDeclaration: "function(){}", arguments: [{ value: "x".repeat(700_000) }, { value: "x".repeat(700_000) }],
    } });
    expect(JSON.stringify(Socket.current.commands[0]).length).toBeGreaterThan(1024 * 1024);
    expect(result).toEqual({ data: "x".repeat(2 * 1024 * 1024) });
    Socket.current.receive({ type: "event", eventSeq: 1, frame: { type: "cdpEvent", tabId: 1, method: "Runtime.consoleAPICalled", params: { data: "x".repeat(2 * 1024 * 1024) } } });
    expect(events).toHaveBeenCalledTimes(1);
    expect(client.closed).toBe(false);
  } finally { client.close(); }
});
it("rejects frame and aggregate overflow before writing without allocating huge payloads", async () => {
  const client = await connect();
  try {
    const original = Buffer.byteLength.bind(Buffer);
    const size = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
      typeof value === "string" && value.includes('"type":"command"') ? HUB_NATIVE_FRAME_MAX_BYTES + 1 : original(value, encoding));
    try { await expect(client.command({ type: "attach", tabId: 1 })).rejects.toThrow("transport limits"); }
    finally { size.mockRestore(); }
    Socket.current.bufferedAmount = HUB_WIRE_BUFFER_MAX_BYTES;
    await expect(client.command({ type: "attach", tabId: 1 })).rejects.toThrow("transport limits");
    expect(Socket.current.commands).toHaveLength(0);
  } finally { client.close(); }
});
