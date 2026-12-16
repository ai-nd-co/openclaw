import { HUB_NATIVE_FRAME_MAX_BYTES, HUB_WIRE_BUFFER_MAX_BYTES } from "../../../chrome-extension/modules/hub-wire-limits.js";
import { hubCommandId, HUB_COMMAND_COUNTER_MAX } from "../../../chrome-extension/modules/hub-command-id.js";
import { canonicalHubOrigin } from "../../../chrome-extension/modules/hub-installation-proof.js";
import { createHubHttp } from "../../../chrome-extension/modules/hub-http.js";
import { isHubNativeCommand } from "../../../chrome-extension/modules/hub-method-policy.js";
import { hasExactKeys, parseStrictJsonObject } from "../../../chrome-extension/modules/strict-json.js";
import { parseExtensionMessage, type RelayCommandBody, type ExtensionToRelayMessage, type RelayTabInfo } from "../extension-relay/relay-protocol.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

const NATIVE_ERROR_CODES = new Set(["native_error", "response_too_large", "deadline_exceeded", "admission_expired", "browser_busy"]);

/** Device error data stays on the authorized browser wire, preserving engine fallbacks. */
export class HubNativeCommandError extends Error {
  constructor(readonly nativeCode: string, message: string) {
    super(message);
    this.name = "HubNativeCommandError";
  }
}

/** One exclusive remote session. It deliberately never retries an uncertain native action. */
export async function connectHubAgent({ hubOrigin, browserId, fingerprint, agent,
  onEvent = () => {}, onClose = () => {}, fetchImpl = fetch, WebSocketImpl = WebSocket,
}: { hubOrigin: string; browserId: string; fingerprint: string; agent: string;
  onEvent?(frame: ExtensionToRelayMessage): void; onClose?(error: Error): void; fetchImpl?: typeof fetch; WebSocketImpl?: typeof WebSocket }) {
  const origin = canonicalHubOrigin(hubOrigin);
  if (!UUID.test(browserId) || !fingerprint || !agent || agent.length > 128) throw new Error("Invalid Hub browser actor");
  let closed = false;
  const post = createHubHttp({ origin, isCurrent: () => !closed, fetchImpl,
    headers: { "X-Hub-Fingerprint": fingerprint, "X-Hub-Agent": agent } });
  const ticket = await post(`/api/browser/browsers/${browserId}/tickets`, {});
  if (!hasExactKeys(ticket, ["ticket", "expiresAt", "sessionId", "relayUrl"]) ||
      typeof ticket.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(ticket.ticket) ||
      !positive(ticket.expiresAt) || ticket.expiresAt <= Date.now() ||
      typeof ticket.sessionId !== "string" || !UUID.test(ticket.sessionId) || typeof ticket.relayUrl !== "string") {
    throw new Error("Invalid Hub agent ticket");
  }
  const relay = new URL(ticket.relayUrl);
  canonicalHubOrigin(`${relay.protocol === "wss:" ? "https:" : relay.protocol === "ws:" ? "http:" : "invalid:"}//${relay.host}`);
  if (!["wss:", "ws:"].includes(relay.protocol) || relay.pathname !== "/browser/hub/agent" ||
      relay.username || relay.password || relay.search || relay.hash) throw new Error("Invalid Hub agent relay");
  const socket = new WebSocketImpl(relay.href, ["agent-hub.browser.v1"]);
  let epoch: number | null = null;
  let grantVersion: number | null = null;
  let eventSeq = 0;
  let commandCounter = 0;
  let tabs: RelayTabInfo[] = [];
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; size: number }>();
  type QueuedCommand = { commandId: string; raw: string; size: number; deadline: number;
    resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
  const queue: QueuedCommand[] = [];
  let retainedBytes = 0;
  let pumping = false;
  // Original Playwright auto-attach fans out across every accessible tab. Keep
  // that fan-out local until the relay has room; an uncertain sent action is never retried.
  function pump() {
    if (pumping || closed) return;
    pumping = true;
    try {
      while (!closed && pending.size < 16 && queue.length) {
        const request = queue.shift()!;
        if (Date.now() >= request.deadline) {
          retainedBytes -= request.size;
          clearTimeout(request.timer);
          request.raw = "";
          request.reject(new Error("Browser command expired before native admission"));
          continue;
        }
        if (socket.bufferedAmount + request.size > HUB_WIRE_BUFFER_MAX_BYTES) {
          retainedBytes -= request.size;
          clearTimeout(request.timer);
          request.raw = "";
          request.reject(new Error("Browser command exceeds transport limits"));
          continue;
        }
        pending.set(request.commandId, request);
        try { socket.send(request.raw); } catch { fail(); }
        finally { request.raw = ""; }
      }
    } finally { pumping = false; }
  }
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const fail = () => {
    if (closed) return;
    closed = true; clearTimeout(handshake);
    const error = new Error("Remote browser session ended; in-flight command outcomes may be unknown. Do not replay them automatically.");
    rejectReady(error);
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
    for (const request of queue.splice(0)) { clearTimeout(request.timer); request.raw = ""; request.reject(error); }
    retainedBytes = 0;
    socket.close(4001, "Browser session ended");
    onClose(error);
  };
  const handshake = setTimeout(fail, 10_000);
  socket.addEventListener("open", () => {
    if (socket.protocol !== "agent-hub.browser.v1" || Date.now() >= Number(ticket.expiresAt)) return fail();
    socket.send(JSON.stringify({ v: 1, type: "authenticate", ticket: ticket.ticket }));
  });
  socket.addEventListener("close", fail);
  socket.addEventListener("error", fail);
  socket.addEventListener("message", (event) => {
    try {
      if (closed || typeof event.data !== "string" || Buffer.byteLength(event.data) > (epoch === null ? 8192 : HUB_NATIVE_FRAME_MAX_BYTES)) return fail();
      const frame = parseStrictJsonObject(event.data);
      if (!frame || frame.v !== 1 || frame.browserId !== browserId || frame.sessionId !== ticket.sessionId) return fail();
      if (epoch === null) {
        if (!hasExactKeys(frame, ["v", "type", "browserId", "sessionId", "epoch", "grantVersion"]) ||
            frame.type !== "ready" || !positive(frame.epoch) || !positive(frame.grantVersion)) return fail();
        epoch = frame.epoch; grantVersion = frame.grantVersion;
        clearTimeout(handshake); resolveReady(); return;
      }
      if (frame.epoch !== epoch) return fail();
      if (frame.type === "event") {
        if (frame.eventSeq !== eventSeq + 1 || Buffer.byteLength(event.data) > HUB_NATIVE_FRAME_MAX_BYTES) return fail();
        const native = parseExtensionMessage(JSON.stringify(frame.frame));
        if (!native || !["hello", "tabs", "cdpEvent", "detached"].includes(native.type)) return fail();
        eventSeq++;
        if (native.type === "hello" || native.type === "tabs") {
          tabs = native.tabs;
        }
        onEvent(native); return;
      }
      if (frame.type !== "result" || typeof frame.commandId !== "string") return fail();
      const request = pending.get(frame.commandId);
      if (!request) return;
      if (Object.hasOwn(frame, "result") === Object.hasOwn(frame, "error")) return fail();
      let nativeError: HubNativeCommandError | undefined;
      if (Object.hasOwn(frame, "error")) {
        const error = frame.error;
        if (!hasExactKeys(error, ["code", "message"]) || typeof error.code !== "string" ||
            !/^[a-z][a-z0-9_]{0,63}$/u.test(error.code) || !NATIVE_ERROR_CODES.has(error.code) ||
            typeof error.message !== "string" || error.message.length > 2048) return fail();
        nativeError = new HubNativeCommandError(error.code, error.message);
      }
      pending.delete(frame.commandId); retainedBytes -= request.size; clearTimeout(request.timer);
      if (nativeError) request.reject(nativeError);
      else request.resolve(frame.result);
      pump();
    } catch { fail(); }
  });
  await ready;
  return {
    browserId, sessionId: String(ticket.sessionId),
    get closed() { return closed; },
    get epoch() { return epoch; },
    get grantVersion() { return grantVersion; },
    get tabs() { return tabs.map((tab) => ({ ...tab })); },
    close: fail,
    command(params: RelayCommandBody, timeoutMs = 30_000): Promise<unknown> {
      if (closed || socket.readyState !== 1) return Promise.reject(new Error("Browser session unavailable"));
      if (!isHubNativeCommand(params) || timeoutMs < 1 || timeoutMs > 30_000 || !Number.isSafeInteger(timeoutMs) || queue.length >= 4096) {
        return Promise.reject(new Error("Unsupported browser command or session capacity"));
      }
      if (commandCounter === HUB_COMMAND_COUNTER_MAX) return Promise.reject(new Error("Hub command counter exhausted"));
      const commandId = hubCommandId(String(ticket.sessionId), ++commandCounter);
      const frame = { v: 1, type: "command", sessionId: ticket.sessionId, commandId,
        deadline: Date.now() + timeoutMs, method: "relay.command", params };
      const raw = JSON.stringify(frame);
      const size = Buffer.byteLength(raw);
      if (size > HUB_NATIVE_FRAME_MAX_BYTES || retainedBytes + size > HUB_WIRE_BUFFER_MAX_BYTES) {
        return Promise.reject(new Error("Browser command exceeds transport limits"));
      }
      return new Promise((resolve, reject) => {
        const request: QueuedCommand = { commandId, raw, size, deadline: frame.deadline, resolve, reject,
          timer: setTimeout(() => {
            if (pending.has(commandId)) { fail(); return; }
            const index = queue.indexOf(request);
            if (index >= 0) {
              queue.splice(index, 1); retainedBytes -= size; request.raw = "";
              reject(new Error("Browser command expired before native admission"));
              pump();
            }
          }, timeoutMs) };
        queue.push(request); retainedBytes += size;
        pump();
      });
    },
  };
}
