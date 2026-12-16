import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ExtensionRelayBridge } from "./relay-bridge.js";
import { FakeSocket, wireExtension, sendHello, replyFor } from "./relay-bridge.test-support.js";

it("captures the exact POST response once and publishes an agent GUID before root download completion", async () => {
  const bytes = Buffer.alloc(700_000); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  let requests = 0; let posted = ""; let cookie = "";
  const server = createServer(async (req, res) => {
    requests++; cookie = req.headers.cookie ?? "";
    for await (const chunk of req) posted += chunk.toString();
    res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="result.bin"' }); res.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw Error("Missing test port");
  const url = `http://127.0.0.1:${address.port}/export`;
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-download-bridge-"));
  const bridge = new ExtensionRelayBridge({ httpDownloadCapture: true });
  let offset = 0; let failedOriginal = 0; let closedStream = 0; let capturedBytes = Buffer.alloc(0);
  const ext = wireExtension(bridge, (message) => {
    if (message.type !== "cdp") return replyFor(message);
    const params = message.params as Record<string, unknown>;
    let result: unknown = {};
    if (message.method === "Fetch.takeResponseBodyAsStream") result = { stream: "owned-response-stream" };
    if (message.method === "IO.read") {
      const size = Number(params.size); const part = capturedBytes.subarray(offset, offset + size); offset += part.length;
      result = { data: part.toString("base64"), base64Encoded: true, eof: offset === capturedBytes.length };
    }
    if (message.method === "IO.close") closedStream++;
    if (message.method === "Fetch.failRequest") failedOriginal++;
    return { type: "result", seq: message.seq, result };
  });
  sendHello(ext.handlers);
  const socket = new FakeSocket(); const client = bridge.attachCdpClientSocket(socket);
  let release: (() => Promise<void>) | undefined;
  const errors: Error[] = [];
  const command = async (id: number, method: string, params: Record<string, unknown>) => {
    client.onMessage(JSON.stringify({ id, method, params }));
    await vi.waitFor(() => expect(socket.frames().find((f) => f.id === id)).toBeDefined());
    const response = socket.frames().find((f) => f.id === id); expect(response?.error).toBeUndefined(); return response?.result;
  };
  try {
    await command(0, "Target.getTargets", {});
    await command(1, "Target.attachToTarget", { targetId: "target-1", flatten: true });
    await command(2, "Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: directory, eventsEnabled: true });
    release = await client.armDownloadCapture("target-1", new AbortController().signal, (error) => errors.push(error));
    // This is the one original browser-side request, never an agent re-fetch.
    const response = await fetch(url, { method: "POST", headers: { cookie: "session=synthetic" }, body: "original-request-body" });
    capturedBytes = Buffer.from(await response.arrayBuffer());
    ext.handlers.onMessage(JSON.stringify({ type: "cdpEvent", tabId: 1, method: "Fetch.requestPaused", params: {
      requestId: "original-post", frameId: "target-1", resourceType: "Document", request: { url, method: "POST" },
      responseStatusCode: 200, responseHeaders: [{ name: "Content-Disposition", value: 'attachment; filename="result.bin"' }, { name: "Content-Length", value: String(bytes.length) }],
    } }));
    await vi.waitFor(() => {
      expect(errors).toEqual([]);
      expect(socket.frames().find((f) => f.method === "Browser.downloadProgress" && (f.params as { state?: string })?.state === "completed")).toBeDefined();
    });
    const begin = socket.frames().find((f) => f.method === "Browser.downloadWillBegin");
    const guid = String((begin?.params as { guid: string }).guid);
    expect(await readFile(path.join(directory, guid))).toEqual(bytes);
    expect({ requests, posted, cookie, failedOriginal, closedStream }).toEqual({ requests: 1, posted: "original-request-body", cookie: "session=synthetic", failedOriginal: 1, closedStream: 1 });
    expect(JSON.stringify(socket.frames())).not.toContain(directory);
  } finally {
    await release?.(); await client.onClose(); bridge.dispose(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true });
  }
});
