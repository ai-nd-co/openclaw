import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { RelayDownloads, type RelayDownloadResponse } from "./relay-downloads.js";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "relay-download-test-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sink = new RelayDownloads((method, params) => events.push({ method, params }), () => {});
  sink.configure({ behavior: "allowAndName", downloadPath: directory, eventsEnabled: true });
  return { directory, events, sink };
}
function source(data: Buffer): RelayDownloadResponse {
  let offset = 0;
  return { frameId: "native-frame", url: "https://task.example/export", suggestedFilename: "../../remote/unsafe.bin",
    read: vi.fn(async (size) => {
      const chunk = data.subarray(offset, offset + size); offset += chunk.length;
      return { data: chunk.toString("base64"), base64Encoded: true, eof: offset === data.length };
    }), finish: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
}
it("writes exact binary chunks to agent GUID artifact before truthful completion; filename is metadata only", async () => {
  const f = await fixture(); const bytes = Buffer.alloc(700_000); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256; const response = source(bytes);
  await f.sink.capture(response);
  const begin = f.events[0]; const guid = String(begin.params.guid);
  expect(await readFile(path.join(f.directory, guid))).toEqual(bytes);
  expect(begin.params.suggestedFilename).toBe("../../remote/unsafe.bin");
  expect(f.events.at(-1)?.params.state).toBe("completed");
  expect(response.finish).toHaveBeenCalledTimes(1); expect(response.cancel).not.toHaveBeenCalled();
  expect(JSON.stringify(f.events)).not.toContain(f.directory);
});
it("never completes or leaves a GUID artifact after native body failure", async () => {
  const f = await fixture(); const response = source(Buffer.from("bytes"));
  response.read = vi.fn(async () => { throw new Error("Native body unavailable"); });
  await expect(f.sink.capture(response)).rejects.toThrow("Native body unavailable");
  expect(f.events.at(-1)?.params.state).toBe("canceled");
  expect(response.cancel).toHaveBeenCalled();
  await expect(readFile(path.join(f.directory, String(f.events[0].params.guid)))).rejects.toMatchObject({ code: "ENOENT" });
});
it("cancellation fences an in-flight chunk and never publishes completion", async () => {
  const f = await fixture(); const response = source(Buffer.from("private"));
  let deliver!: (value: { data: string; eof: boolean }) => void;
  response.read = vi.fn(() => new Promise((resolve) => { deliver = resolve; }));
  const operation = f.sink.capture(response); const outcome = expect(operation).rejects.toThrow();
  await vi.waitFor(() => expect(deliver).toBeTypeOf("function"));
  const cancel = f.sink.cancel(String(f.events[0].params.guid));
  deliver({ data: "private", eof: true }); await Promise.all([cancel, outcome]);
  expect(f.events.some((event) => event.params.state === "completed")).toBe(false);
});
