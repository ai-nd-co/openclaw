import { expect, it } from "vitest";
import { ExtensionRelayBridge } from "./relay-bridge.js";
import { FakeSocket, wireExtension, sendHello, flush, replyFor } from "./relay-bridge.test-support.js";

it("routes default-profile operations through an owned ordinary tab only in Hub mode", async () => {
  const bridge = new ExtensionRelayBridge({ nativeProfileOperations: true });
  const ext = wireExtension(bridge); sendHello(ext.handlers);
  const socket = new FakeSocket(); const client = bridge.attachCdpClientSocket(socket);
  try {
    client.onMessage(JSON.stringify({ id: 1, method: "Storage.getCookies" })); await flush();
    expect(socket.frames().find((f) => f.id === 1)?.result).toEqual({ ok: true, echoed: "Storage.getCookies" });
    expect(ext.socket.frames().filter((f) => f.type === "cdp")).toContainEqual(expect.objectContaining({ tabId: 1, method: "Storage.getCookies", params: {} }));
    const before = ext.socket.sent.length;
    client.onMessage(JSON.stringify({ id: 2, method: "Storage.clearCookies", params: { browserContextId: "unrelated-context" } })); await flush();
    expect(socket.frames().find((f) => f.id === 2)?.error).toBeDefined();
    expect(ext.socket.sent.length).toBe(before);
  } finally { await client.onClose(); bridge.dispose(); }
});

it("preserves original local-extension unsupported behavior without forwarding global operations", async () => {
  const bridge = new ExtensionRelayBridge(); const ext = wireExtension(bridge); sendHello(ext.handlers);
  const socket = new FakeSocket(); const client = bridge.attachCdpClientSocket(socket);
  try {
    client.onMessage(JSON.stringify({ id: 1, method: "Storage.getCookies" })); await flush();
    expect(socket.frames().find((f) => f.id === 1)?.error).toBeDefined();
    expect(ext.socket.frames().some((f) => f.type === "attach" || f.type === "cdp")).toBe(false);
  } finally { await client.onClose(); bridge.dispose(); }
});

it("retains an unattached tab claim until the asynchronous profile operation settles", async () => {
  const bridge = new ExtensionRelayBridge({ nativeProfileOperations: true });
  let pendingSeq: number | undefined;
  const ext = wireExtension(bridge, (message) => {
    if (message.type === "cdp" && message.method === "Storage.getCookies") { pendingSeq = message.seq; return null; }
    return replyFor(message);
  }); sendHello(ext.handlers);
  const socket = new FakeSocket(); const client = bridge.attachCdpClientSocket(socket);
  try {
    client.onMessage(JSON.stringify({ id: 1, method: "Storage.getCookies" }));
    await flush();
    expect(pendingSeq).toBeTypeOf("number");
    expect(ext.socket.frames().some((f) => f.type === "detach")).toBe(false);
    ext.handlers.onMessage(JSON.stringify({ type: "result", seq: pendingSeq, result: { cookies: [] } }));
    await flush();
    expect(socket.frames().find((f) => f.id === 1)?.result).toEqual({ cookies: [] });
    expect(ext.socket.frames().some((f) => f.type === "detach")).toBe(true);
  } finally { await client.onClose(); bridge.dispose(); }
});
