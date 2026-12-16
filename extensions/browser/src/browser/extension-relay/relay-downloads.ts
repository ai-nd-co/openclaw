import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { writeExternalFileWithinOutputRoot } from "../output-files.js";

/** An exact intercepted response. Handles, browser filenames and cookies stay in its owner. */
export type RelayDownloadResponse = {
  frameId: string;
  url: string;
  suggestedFilename: string;
  totalBytes?: number;
  read(size: number): Promise<{ data: string; base64Encoded?: boolean; eof: boolean }>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
};
export type RelayDownloadObserver = (response: RelayDownloadResponse) => Promise<void>;
type RecordState = { source: RelayDownloadResponse; controller: AbortController; done?: Promise<void> };
const CHUNK_BYTES = 256 * 1024;

/** Materializes the original Playwright GUID artifact before reporting completion. */
export class RelayDownloads {
  private directory?: string;
  private eventsEnabled = false;
  private retired = false;
  private readonly active = new Map<string, RecordState>();

  constructor(
    private readonly emit: (method: string, params: Record<string, unknown>) => void,
    private readonly assertCurrent: () => void,
  ) {}

  configure(params: Record<string, unknown>): void {
    this.assertCurrent();
    if (this.retired) throw new Error("Download transport retired");
    if (this.active.size) throw new Error("Cannot reconfigure active download transfers");
    if (params.browserContextId !== undefined) throw new Error("Extension downloads use the existing default browser context");
    if (params.behavior === "deny") { this.directory = undefined; this.eventsEnabled = false; return; }
    if (params.behavior !== "allowAndName" || typeof params.downloadPath !== "string" || !path.isAbsolute(params.downloadPath)) {
      throw new Error("Extension download capture requires an agent-local allowAndName directory");
    }
    // This path belongs exclusively to the agent's Playwright artifact owner.
    this.directory = params.downloadPath;
    this.eventsEnabled = params.eventsEnabled === true;
  }

  capture: RelayDownloadObserver = async (source) => {
    this.assertCurrent();
    const directory = this.directory;
    if (this.retired || !directory || !this.eventsEnabled) {
      await source.cancel();
      throw new Error("Playwright download transport is not configured");
    }
    if (!/^https?:\/\//u.test(source.url)) {
      await source.cancel();
      throw new Error("Extension byte capture supports intercepted HTTP(S) download responses only");
    }
    const guid = randomUUID();
    const record: RecordState = { source, controller: new AbortController() };
    const assertLive = () => {
      record.controller.signal.throwIfAborted(); this.assertCurrent();
      if (this.retired || this.active.get(guid) !== record) throw new Error("Download transfer retired");
    };
    this.active.set(guid, record);
    const destination = path.join(directory, guid);
    const execute = async () => {
      let receivedBytes = 0;
      let published = false;
      try {
        this.emit("Browser.downloadWillBegin", { guid, frameId: source.frameId, url: source.url, suggestedFilename: source.suggestedFilename });
        await writeExternalFileWithinOutputRoot({ rootDir: directory, path: destination, write: async (temporary) => {
          assertLive();
          const file = await open(temporary, "w");
          try {
            for (;;) {
              assertLive();
              const chunk = await source.read(CHUNK_BYTES);
              assertLive();
              if (typeof chunk?.data !== "string" || typeof chunk.eof !== "boolean" ||
                  (chunk.base64Encoded !== undefined && typeof chunk.base64Encoded !== "boolean")) throw new Error("Invalid download stream chunk");
              if (chunk.base64Encoded && (!/^[A-Za-z0-9+/]*={0,2}$/u.test(chunk.data) || chunk.data.length % 4 !== 0)) throw new Error("Invalid base64 download chunk");
              const bytes = Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8");
              if (bytes.length > CHUNK_BYTES || (!bytes.length && !chunk.eof)) throw new Error("Invalid download stream progress");
              if (bytes.length) {
                await file.writeFile(bytes);
                assertLive();
                receivedBytes += bytes.length;
                this.emit("Browser.downloadProgress", { guid, state: "inProgress", receivedBytes, totalBytes: source.totalBytes ?? 0 });
              }
              if (chunk.eof) break;
            }
          } finally { await file.close(); }
          assertLive();
        } });
        published = true;
        assertLive();
        await source.finish();
        assertLive();
        this.emit("Browser.downloadProgress", { guid, state: "completed", receivedBytes, totalBytes: receivedBytes });
      } catch (error) {
        await source.cancel().catch(() => {});
        if (published) await rm(destination, { force: true }).catch(() => {});
        this.emit("Browser.downloadProgress", { guid, state: "canceled", receivedBytes, totalBytes: source.totalBytes ?? 0 });
        throw error;
      } finally { this.active.delete(guid); }
    };
    record.done = execute();
    return await record.done;
  };

  async cancel(guid: string): Promise<void> {
    const record = this.active.get(guid);
    if (!record) return;
    record.controller.abort(new Error("Download was canceled"));
    await record.source.cancel();
    await record.done?.catch(() => {});
  }

  async dispose(): Promise<void> {
    this.retired = true;
    await Promise.allSettled([...this.active.keys()].map((guid) => this.cancel(guid)));
  }
}
