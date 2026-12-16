import { expect, it, vi } from "vitest";
import { RelaySessionOwner, type RelaySessionClient } from "./relay-session-owner.js";

function fixture() {
  const client: RelaySessionClient = { socket: { send() {} }, sessions: new Map() };
  const clients = new Set([client]);
  const retire = vi.fn(async () => {}); const report = vi.fn();
  const sessions = new RelaySessionOwner(clients, retire, report, () => false);
  const send = vi.fn(async (_child: string | undefined, _method: string) => ({}));
  sessions.registerRoot(7, "native-target", "native-root", send);
  return { client, clients, sessions, send, retire, report };
}
it("pins the exact acquisition and an old release cannot retire a newer arm", async () => {
  const f = fixture(); const observe = vi.fn(async () => {});
  const first = await f.sessions.armDownloadCapture(f.client, "native-root", observe, new AbortController().signal);
  const second = await f.sessions.armDownloadCapture(f.client, "native-root", observe, new AbortController().signal);
  expect(f.sessions.hasRootSessions("native-root")).toBe(true);
  await first(); await first(); expect(f.sessions.hasRootSessions("native-root")).toBe(true);
  expect(f.retire).not.toHaveBeenCalled(); await second();
  expect(f.sessions.hasRootSessions("native-root")).toBe(false); expect(f.retire).toHaveBeenCalledOnce();
  f.sessions.dispose();
});
it("signal abort releases the physical claim and client close waits native disable", async () => {
  const f = fixture(); const controller = new AbortController();
  const release = await f.sessions.armDownloadCapture(f.client, "native-root", async () => {}, controller.signal);
  controller.abort(); await release();
  expect(f.sessions.hasRootSessions("native-root")).toBe(false);
  expect(f.send).toHaveBeenCalledWith(undefined, "Fetch.disable", undefined, expect.any(AbortSignal));
  const second = await f.sessions.armDownloadCapture(f.client, "native-root", async () => {}, new AbortController().signal);
  f.clients.delete(f.client); await f.sessions.close(f.client); await second();
  expect(f.sessions.hasRootSessions("native-root")).toBe(false); f.sessions.dispose();
});
it("abort during native arming never leaves a live claim after the native ACK", async () => {
  const f = fixture(); let ack!: () => void;
  const gate = new Promise<void>((resolve) => { ack = resolve; });
  f.send.mockImplementationOnce(async () => { await gate; return {}; });
  const controller = new AbortController();
  const pending = f.sessions.armDownloadCapture(f.client, "native-root", async () => {}, controller.signal);
  const rejected = expect(pending).rejects.toThrow("retired while capture");
  await vi.waitFor(() => expect(f.send).toHaveBeenCalled());
  controller.abort(); ack(); await rejected;
  expect(f.sessions.hasRootSessions("native-root")).toBe(false); f.sessions.dispose();
});
