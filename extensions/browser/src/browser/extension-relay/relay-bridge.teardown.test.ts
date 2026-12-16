import { expect, it } from "vitest";
import { ExtensionRelayBridge } from "./relay-bridge.js";
import { flush, replyFor, sendHello, wireExtension } from "./relay-bridge.test-support.js";
import { createRelayClient } from "./relay-runtime.test-support.js";
import type { RelayToExtensionMessage } from "./relay-protocol.js";

it("keeps a releasing native download claim pinned through cleanup ACK when the client closes", async () => {
  const bridge = new ExtensionRelayBridge({ httpDownloadCapture: true });
  let disabling: Exclude<RelayToExtensionMessage, { type: "ping" }> | undefined;
  let evaluating = false;
  const extension = wireExtension(bridge, (command) => {
    if (command.type === "cdp" && command.method === "Fetch.disable") { disabling = command; return null; }
    if (command.type === "cdp" && command.method === "Runtime.evaluate") { evaluating = true; return null; }
    return replyFor(command);
  });
  sendHello(extension.handlers);
  const client = createRelayClient(bridge);
  let releasing: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    const session = await client.attach();
    await client.request("Browser.setDownloadBehavior", undefined, { behavior: "allowAndName", downloadPath: "/tmp/agent-download-artifacts", eventsEnabled: true });
    const release = await client.handlers.armDownloadCapture("target-1", new AbortController().signal);
    const evaluation = client.send("Runtime.evaluate", session, { expression: "pending()", awaitPromise: true });
    await flush(); expect(evaluating).toBe(true);
    releasing = Promise.allSettled([release()]);
    await flush(); expect(disabling).toBeDefined();
    const closing = Promise.allSettled([client.close()]);
    await flush();
    expect(extension.socket.frames().filter((frame) => frame.type === "detach")).toHaveLength(0);
    expect(client.frame(evaluation)).toBeUndefined();
    extension.handlers.onMessage(JSON.stringify({ type: "result", seq: disabling!.seq, result: {} }));
    expect(await releasing).toEqual([{ status: "fulfilled", value: undefined }]);
    expect(await closing).toEqual([{ status: "fulfilled", value: undefined }]);
    await flush();
    expect(extension.socket.frames().filter((frame) => frame.type === "detach")).toHaveLength(1);
    expect(client.frame(evaluation)).toBeUndefined(); // The closed transport owns rejection of its caller RPCs.
  } finally {
    if (disabling) extension.handlers.onMessage(JSON.stringify({ type: "result", seq: disabling.seq, result: {} }));
    await releasing; await client.close().catch(() => {}); bridge.dispose(); await flush();
  }
});

it("preserves a genuine native cleanup failure instead of acknowledging a successful release", async () => {
  const bridge = new ExtensionRelayBridge({ httpDownloadCapture: true });
  const extension = wireExtension(bridge, (command) => command.type === "cdp" && command.method === "Fetch.disable"
    ? { type: "error", seq: command.seq, message: "native disable failed" } : replyFor(command));
  sendHello(extension.handlers);
  const client = createRelayClient(bridge);
  try {
    await client.attach();
    await client.request("Browser.setDownloadBehavior", undefined, { behavior: "allowAndName", downloadPath: "/tmp/agent-download-artifacts", eventsEnabled: true });
    const release = await client.handlers.armDownloadCapture("target-1", new AbortController().signal);
    await expect(release()).rejects.toThrow("native disable failed");
    await flush();
    expect(extension.socket.frames().some((frame) => frame.type === "detach")).toBe(true);
  } finally { await client.close().catch(() => {}); bridge.dispose(); await flush(); }
});
