import { expect, it, vi } from "vitest";
import { RelayFetch } from "./relay-fetch.js";
import type { RelayDownloadResponse } from "./relay-downloads.js";

function fixture() {
  const send = vi.fn(async (method: string) => method === "Fetch.takeResponseBodyAsStream" ? { stream: "native-stream" } : method === "IO.read" ? { data: "AP8=", base64Encoded: true, eof: true } : {});
  const fetch = new RelayFetch(send);
  const response = (id: string, attachment = true) => fetch.event("Fetch.requestPaused", { requestId: id, frameId: "frame", responseStatusCode: 200,
    request: { url: "https://task.example/export", method: "POST" }, responseHeaders: [{ name: "Content-Disposition", value: attachment ? 'attachment; filename="out.bin"' : 'inline' }] });
  return { fetch, send, response };
}
it("one physical Fetch owner augments request routing and captures only armed attachment responses", async () => {
  const f = fixture(); const routed = vi.fn(); const owner = {};
  await f.fetch.command(owner, routed, "Fetch.enable", { patterns: [{ requestStage: "Request" }], handleAuthRequests: true });
  let captured!: RelayDownloadResponse; let done!: () => void;
  const observerDone = new Promise<void>((resolve) => { done = resolve; });
  const observed = vi.fn(async (source: RelayDownloadResponse) => { captured = source; await observerDone; });
  const release = await f.fetch.armDownloadCapture({}, observed);
  expect(f.send).toHaveBeenLastCalledWith("Fetch.enable", { patterns: [{ requestStage: "Request" }, { requestStage: "Response", urlPattern: "*" }], handleAuthRequests: true });
  f.fetch.event("Fetch.requestPaused", { requestId: "ordinary", request: { url: "https://task.example/" } });
  expect(routed).toHaveBeenCalledTimes(1);
  f.response("download"); expect(observed).toHaveBeenCalledTimes(1);
  expect(await captured.read(256)).toEqual({ data: "AP8=", base64Encoded: true, eof: true });
  await captured.finish(); done();
  expect(f.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId: "download", errorReason: "Aborted" });
  expect(f.send).toHaveBeenCalledWith("IO.close", { handle: "native-stream" });
  await release(); expect(f.send).toHaveBeenLastCalledWith("Fetch.enable", { patterns: [{ requestStage: "Request" }], handleAuthRequests: true });
  f.fetch.dispose();
});
it("passes non-download responses and rejects existing response-handler ownership without stealing it", async () => {
  const f = fixture(); const observe = vi.fn(async () => {}); const release = await f.fetch.armDownloadCapture({}, observe);
  f.response("inline", false); await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith("Fetch.continueResponse", { requestId: "inline" }));
  expect(observe).not.toHaveBeenCalled(); await release();
  await f.fetch.command({}, () => {}, "Fetch.enable", { patterns: [{ requestStage: "Response" }] });
  await expect(f.fetch.armDownloadCapture({}, observe)).rejects.toThrow("response interceptor");
  f.fetch.dispose();
});

it("unsupported blob/data starts report an explicit feature error without taking any response body", async () => {
  const f = fixture(); const onError = vi.fn(); const release = await f.fetch.armDownloadCapture({}, async () => {}, onError);
  expect(f.fetch.downloadUnavailable({ url: "blob:https://task.example/id", frameId: "frame" })).toBe(true);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("blob, data and file") }));
  expect(f.send.mock.calls.some(([method]) => method === "Fetch.takeResponseBodyAsStream")).toBe(false);
  await release(); f.fetch.dispose();
});
