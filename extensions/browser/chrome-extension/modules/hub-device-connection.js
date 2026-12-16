import { HUB_NATIVE_FRAME_MAX_BYTES, HUB_WIRE_BUFFER_MAX_BYTES } from "./hub-wire-limits.js";
import { canonicalHubOrigin, createHubInstallationProof, HUB_CHALLENGE_FUTURE_MAX_MS } from "./hub-installation-proof.js";
import { hasExactKeys, parseStrictJsonObject } from "./strict-json.js";
import { createHubHttp } from "./hub-http.js";

const PROTOCOL = "agent-hub.browser.v1";
const encoder = new TextEncoder();
// The relay pings every ~20 s and accepts an unsolicited {v,type:"pong"} as a
// liveness frame; no other device-initiated frame is valid before a session.
// Chrome 116+ counts WebSocket traffic as service-worker activity, so this
// also keeps the MV3 worker (and with it the socket) from idling out.
export const HUB_DEVICE_KEEPALIVE_MS = 20_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** One connection attempt. The background paces reconnects; commands are never replayed. */
export async function connectHubDevice({
  hubOrigin, browserId, privateKey, isCurrent, cleanup, onReady, onFrame, onClose,
  onRelayOrigin = () => {},
  fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket,
  cryptoApi = globalThis.crypto, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, keepaliveMs = HUB_DEVICE_KEEPALIVE_MS,
}) {
  const origin = canonicalHubOrigin(hubOrigin);
  // The proof helper validates the identifier and key before network activity.
  const deviceProof = createHubInstallationProof({
    kind: "device", origin, browserId, privateKey, cryptoApi, now,
  });
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("Hub connection attempt was retired");
  };
  const post = createHubHttp({ origin, isCurrent, fetchImpl });
  const base = `/api/browser/devices/${browserId}`;
  const challenge = await post(`${base}/challenge`, {});
  const signature = await deviceProof(challenge);
  assertCurrent();
  const ticket = await post(`${base}/tickets`, { nonce: challenge.nonce, signature });
  if (hasExactKeys(ticket, ["status"]) && ticket.status === "pending") {
    return { state: "pending", close() {} };
  }
  if (!hasExactKeys(ticket, ["ticket", "relayUrl", "expiresAt"]) ||
      typeof ticket.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(ticket.ticket) ||
      !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= now() || ticket.expiresAt > now() + HUB_CHALLENGE_FUTURE_MAX_MS) {
    throw new Error("Invalid Hub device ticket");
  }
  const relay = new URL(ticket.relayUrl);
  if (relay.protocol !== "wss:" && !(relay.protocol === "ws:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(relay.hostname))) {
    throw new Error("Hub relay requires WSS");
  }
  if (relay.username || relay.password || relay.search || relay.hash || relay.pathname !== "/browser/hub/device") {
    throw new Error("Invalid Hub device relay URL");
  }
  const relayOrigin = `${relay.protocol === "wss:" ? "https:" : "http:"}//${relay.host}`;
  onRelayOrigin(relayOrigin);
  const relayProof = createHubInstallationProof({ kind: "relay", origin: relayOrigin,
    browserId, privateKey, cryptoApi, now });
  assertCurrent();
  const socket = new WebSocketImpl(relay.href, [PROTOCOL]);
  let state = "connecting";
  let connectionId;
  let timer;
  let keepalive;
  let closed = false;
  const current = () => !closed && isCurrent();
  const finish = () => {
    if (closed) return;
    closed = true;
    state = "closed";
    clearTimer(timer);
    clearTimer(keepalive);
    // Owner closes admission and retires native attachments on every socket loss.
    onClose();
  };
  // close() on a socket that is still connecting may dispatch "error" synchronously
  // in some runtimes; closing once keeps that from re-entering fail().
  let closing = false;
  const shut = (code, reason) => {
    if (closing) return;
    closing = true;
    try { socket.close(code, reason); } catch { /* already closed */ }
  };
  const close = () => {
    finish();
    shut(1000, "Hub connection closed");
  };
  const fail = () => {
    finish();
    shut(4001, "Hub device protocol failed");
  };
  const send = (frame) => {
    if (!current() || socket.readyState !== 1) throw new Error("Hub device socket is unavailable");
    const raw = JSON.stringify(frame);
    const size = encoder.encode(raw).byteLength;
    if (size > (state === "ready" ? HUB_NATIVE_FRAME_MAX_BYTES : 8192) ||
        socket.bufferedAmount + size > HUB_WIRE_BUFFER_MAX_BYTES) throw new Error("Hub device transport limits exceeded");
    socket.send(raw);
  };
  timer = setTimer(fail, 10_000);
  socket.addEventListener("open", () => {
    try {
      if (!current() || socket.protocol !== PROTOCOL || now() >= ticket.expiresAt) return fail();
      state = "challenge";
      send({ v: 1, type: "authenticate", ticket: ticket.ticket });
    } catch { fail(); }
  });
  let messages = Promise.resolve();
  let queuedMessages = 0;
  let queuedBytes = 0;
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return fail();
    const size = encoder.encode(event.data).byteLength;
    if (size > (state === "ready" ? HUB_NATIVE_FRAME_MAX_BYTES : 8192) ||
        queuedMessages >= 16 || queuedBytes + size > HUB_WIRE_BUFFER_MAX_BYTES) return fail();
    queuedMessages++; queuedBytes += size;
    messages = messages.then(async () => {
      if (!current()) return fail();
      if (size >
          (state === "ready" ? HUB_NATIVE_FRAME_MAX_BYTES : 8 * 1024)) return fail();
      const frame = parseStrictJsonObject(event.data);
      if (!frame || frame.v !== 1) return fail();
      if (state === "challenge") {
        const proof = await relayProof(frame);
        if (!current()) return fail();
        state = "proof";
        send({ v: 1, type: "proof", signature: proof });
      } else if (state === "proof") {
        if (!hasExactKeys(frame, ["v", "type", "browserId", "connectionId"]) ||
            frame.type !== "ready" || frame.browserId !== browserId ||
            typeof frame.connectionId !== "string" || !uuid.test(frame.connectionId)) return fail();
        state = "cleaning";
        connectionId = frame.connectionId;
        // Closing/replacing the socket during cleanup must never acknowledge it.
        await cleanup();
        if (!current()) return fail();
        send({ v: 1, type: "device.cleaned", browserId, connectionId });
        state = "ready";
        clearTimer(timer);
        const beat = () => {
          if (!current()) return;
          try { send({ v: 1, type: "pong" }); } catch { return fail(); }
          keepalive = setTimer(beat, keepaliveMs);
        };
        keepalive = setTimer(beat, keepaliveMs);
        await onReady({ browserId, connectionId });
      } else if (state === "ready") {
        if (hasExactKeys(frame, ["v", "type"]) && frame.type === "ping") {
          send({ v: 1, type: "pong" });
          return;
        }
        if (!["session.start", "session.end", "command", "ping"].includes(frame.type)) return fail();
        // Command execution may await native work. Session.end must still retire
        // admission immediately while that work is in flight.
        void Promise.resolve(onFrame(frame)).catch(fail);
      } else {
        fail();
      }
    }).catch(fail).finally(() => { queuedMessages -= 1; queuedBytes -= size; });
  });
  socket.addEventListener("close", finish);
  socket.addEventListener("error", fail);
  return {
    get state() { return state; },
    close,
    send(frame) {
      if (state !== "ready") throw new Error("Hub device cleanup is not complete");
      send(frame);
    },
  };
}
