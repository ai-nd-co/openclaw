import { expect, it, vi } from "vitest";
import { connectHubAgent, HubNativeCommandError } from "./agent-client.js";
const browserId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
type Command = { commandId: string; params: { tabId: number }; deadline: number };
class Socket extends EventTarget {
  static current: Socket;
  protocol = "agent-hub.browser.v1"; readyState = 1; bufferedAmount = 0;
  commands: Command[] = []; active = new Set<string>(); peak = 0;
  constructor() { super(); Socket.current = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
  receive(frame: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ v: 1, browserId, sessionId, epoch: 1, ...frame }) })); }
  send(raw: string) {
    const frame = JSON.parse(raw);
    if (frame.type === "authenticate") queueMicrotask(() => this.receive({ type: "ready", grantVersion: 1 }));
    else { this.commands.push(frame); this.active.add(frame.commandId); this.peak = Math.max(this.peak, this.active.size); }
  }
  complete(command: Command, error = false) {
    this.active.delete(command.commandId);
    this.receive({ type: "result", commandId: command.commandId, ...(error ? { error: { code: "native_error", message: "Synthetic native command failed" } } : { result: { targetId: `target-${command.params.tabId}` } }) });
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}
async function connect() {
  return connectHubAgent({ hubOrigin: "https://hub.example", browserId, fingerprint: "synthetic", agent: "test",
    fetchImpl: async () => new Response(JSON.stringify({ ticket: "x".repeat(43), expiresAt: Date.now() + 5000, sessionId, relayUrl: "wss://relay.example/browser/hub/agent" })),
    WebSocketImpl: Socket as unknown as typeof WebSocket,
  });
}
it("drains forty parallel native attachments FIFO with at most sixteen sent commands", async () => {
  const client = await connect(); const socket = Socket.current;
  try {
    const requests = Array.from({ length: 40 }, (_, tabId) => client.command({ type: "attach", tabId }));
    expect(socket.commands).toHaveLength(16);
    for (let index = 0; index < 40; index++) socket.complete(socket.commands[index]);
    await expect(Promise.all(requests)).resolves.toHaveLength(40);
    expect(socket.commands.map((command) => command.params.tabId)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(socket.peak).toBe(16);
  } finally { client.close(); }
});
it("expires unsent work against its caller deadline without sending it or retiring the live session", async () => {
  const client = await connect(); vi.useFakeTimers(); const socket = Socket.current;
  try {
    const sent = Array.from({ length: 16 }, (_, tabId) => client.command({ type: "attach", tabId }));
    const queued = client.command({ type: "attach", tabId: 99 }, 50);
    const expired = expect(queued).rejects.toThrow("expired before native admission");
    await vi.advanceTimersByTimeAsync(51); await expired;
    expect(socket.commands).toHaveLength(16); expect(client.closed).toBe(false);
    for (let i = 0; i < 16; i++) socket.complete(socket.commands[i]);
    await Promise.all(sent); expect(socket.commands).toHaveLength(16);
    const afterGap = client.command({ type: "attach", tabId: 100 });
    expect(socket.commands[16].commandId).toBe(sessionId.slice(0, 24) + "000000000012");
    socket.complete(socket.commands[16]); await afterGap;
  } finally { client.close(); vi.useRealTimers(); }
});
it("rejects sent and queued requests on loss without replaying unsent work", async () => {
  const client = await connect(); const socket = Socket.current;
  const requests = Array.from({ length: 40 }, (_, tabId) => client.command({ type: "attach", tabId }));
  const outcomes = Promise.allSettled(requests);
  socket.close();
  expect((await outcomes).every((result) => result.status === "rejected")).toBe(true);
  expect(socket.commands).toHaveLength(16); expect(client.closed).toBe(true);
});
it("a sent timeout ends the session instead of pumping queued work into uncertain native capacity", async () => {
  const client = await connect(); vi.useFakeTimers(); const socket = Socket.current;
  try {
    const requests = Array.from({ length: 40 }, (_, tabId) => client.command({ type: "attach", tabId }, tabId === 0 ? 50 : 1000));
    const outcomes = Promise.allSettled(requests);
    await vi.advanceTimersByTimeAsync(51);
    expect((await outcomes).every((result) => result.status === "rejected")).toBe(true);
    expect(socket.commands).toHaveLength(16); expect(client.closed).toBe(true);
  } finally { client.close(); vi.useRealTimers(); }
});

it("releases a native slot after an error and sends the next queued command once", async () => {
  const client = await connect(); const socket = Socket.current;
  const requests = Array.from({ length: 17 }, (_, tabId) => client.command({ type: "attach", tabId }));
  const outcomes = Promise.allSettled(requests);
  try {
    socket.complete(socket.commands[0], true);
    expect(socket.commands).toHaveLength(17);
    expect(socket.commands[16].params.tabId).toBe(16);
    for (let i = 1; i < 17; i++) socket.complete(socket.commands[i]);
    const results = await outcomes;
    expect(results[0].status).toBe("rejected");
    expect(results.slice(1).every((result) => result.status === "fulfilled")).toBe(true);
    expect(socket.peak).toBe(16);
  } finally { client.close(); }
});

it("bounds unsent queue count while preserving the sixteen native slots", async () => {
  const client = await connect(); const socket = Socket.current;
  const requests = Array.from({ length: 16 + 4096 }, (_, tabId) => client.command({ type: "attach", tabId }));
  const outcomes = Promise.allSettled(requests);
  try {
    await expect(client.command({ type: "attach", tabId: 9999 })).rejects.toThrow("capacity");
    expect(socket.commands).toHaveLength(16);
  } finally { client.close(); await outcomes; }
});

it("bounds pending plus queued UTF-8 bytes independently of queue count without allocating huge frames", async () => {
  const client = await connect(); const socket = Socket.current;
  const original = Buffer.byteLength.bind(Buffer);
  const size = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
    typeof value === "string" && value.includes('"type":"command"') ? 64 * 1024 * 1024 : original(value, encoding));
  const requests = Array.from({ length: 2 }, (_, tabId) => client.command({ type: "attach", tabId }));
  const outcomes = Promise.allSettled(requests);
  try {
    await expect(client.command({ type: "attach", tabId: 99 })).rejects.toThrow("transport limits");
    expect(socket.commands).toHaveLength(2);
    socket.complete(socket.commands[0]);
    const replacement = client.command({ type: "attach", tabId: 100 });
    expect(socket.commands).toHaveLength(3);
    socket.complete(socket.commands[1]); socket.complete(socket.commands[2]);
    await replacement;
  } finally { size.mockRestore(); client.close(); await outcomes; }
});


it.each([
  ["native_error", "Invalid parameters: unknown parameter generateTaggedPDF"],
  ["native_error", "Target closed"],
  ["response_too_large", "Native response exceeds limit"],
  ["deadline_exceeded", "deadline_exceeded"],
  ["admission_expired", "admission_expired"],
  ["browser_busy", "Native command byte capacity exceeded"],
])("preserves authorized native error text and code %s", async (code, message) => {
  const client = await connect(); const socket = Socket.current;
  try {
    const request = client.command({ type: "attach", tabId: 7 });
    const observed = request.catch((error: unknown) => error);
    socket.receive({ type: "result", commandId: socket.commands[0].commandId, error: { code, message } });
    const error = await observed;
    expect(error).toBeInstanceOf(HubNativeCommandError);
    expect(error).toMatchObject({ message, nativeCode: code });
    expect(client.closed).toBe(false);
    expect(socket.commands).toHaveLength(1);
  } finally { client.close(); }
});

it.each([
  null,
  { code: "native_error" },
  { code: "native_error", message: 17 },
  { code: "native_error", message: "x".repeat(2049) },
  { code: "native_error", message: "safe", unexpected: true },
  { code: "native_error\nextra", message: "safe" },
  { code: "invented_error", message: "safe" },
])("fails closed on malformed or unknown native error %# without replay", async (error) => {
  const client = await connect(); const socket = Socket.current;
  const requests = Array.from({ length: 20 }, (_, tabId) => client.command({ type: "attach", tabId }));
  const outcomes = Promise.allSettled(requests);
  socket.receive({ type: "result", commandId: socket.commands[0].commandId, error });
  expect((await outcomes).every((result) => result.status === "rejected")).toBe(true);
  expect(client.closed).toBe(true);
  expect(socket.commands).toHaveLength(16);
});

it("keeps one SDK session usable beyond 4096 commands with canonical monotonic session-bound IDs", async () => {
  const client = await connect(); const socket = Socket.current;
  try {
    for (let counter = 1; counter <= 5000; counter++) {
      const request = client.command({ type: "attach", tabId: counter });
      const command = socket.commands[counter - 1];
      expect(command.commandId).toBe(sessionId.slice(0, 24) + counter.toString(16).padStart(12, "0"));
      socket.complete(command); await request;
    }
    expect(client.closed).toBe(false);
  } finally { client.close(); }
});
