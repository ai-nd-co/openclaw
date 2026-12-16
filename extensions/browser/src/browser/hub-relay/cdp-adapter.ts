import type { ConnectOverCDPTransport } from "playwright-core";
import { ExtensionRelayBridge } from "../extension-relay/relay-bridge.js";
import type { RelayToExtensionMessage } from "../extension-relay/relay-protocol.js";
import { connectHubAgent } from "./agent-client.js";
import type { PreparedDownloadTransport } from "../pw-download-transport.js";

type HubOptions = Parameters<typeof connectHubAgent>[0];
type NativeSession = Pick<Awaited<ReturnType<typeof connectHubAgent>>, "command" | "close" | "closed">;
type Connector = (options: HubOptions) => Promise<NativeSession>;

/** Reuse the extension CDP owner; only replace its authenticated native link. */
export async function connectHubCdpAdapter(
  options: Omit<HubOptions, "onEvent" | "onClose">,
  connect: Connector = connectHubAgent,
) {
  const bridge = new ExtensionRelayBridge({ nativeProfileOperations: true, httpDownloadCapture: true });
  let native: NativeSession | undefined;
  let ended = false;
  let closing: Promise<void> | undefined;
  const transports = new Set<ConnectOverCDPTransport>();
  const cleanups = new Set<Promise<void>>();
  const fail = (reason: string) => {
    if (ended) return;
    ended = true;
    extension.onClose();
    bridge.dispose();
    native?.close();
    for (const transport of transports) transport.onclose?.(reason);
    transports.clear();
  };
  const extension = bridge.attachExtensionSocket({
    send(raw) {
      const message = JSON.parse(raw) as RelayToExtensionMessage;
      // Hub owns the real device heartbeat. Its lifecycle callback invalidates
      // this virtual socket immediately, including when no commands are pending.
      if (message.type === "ping") {
        extension.onMessage(JSON.stringify({ type: "pong" }));
        return;
      }
      const { seq, ...body } = message;
      if (!native || ended) throw new Error("Hub native session unavailable");
      void native.command(body).then(
        (result) => {
          if (!ended) extension.onMessage(JSON.stringify({ type: "result", seq, result }));
        },
        (error: unknown) => {
          if (!ended) extension.onMessage(JSON.stringify({ type: "error", seq,
            message: error instanceof Error ? error.message : String(error) }));
        },
      );
    },
    close(_code, reason) { fail(reason ?? "Hub native link closed"); },
  });
  try {
    native = await connect({ ...options,
      onEvent(frame) { if (!ended) extension.onMessage(JSON.stringify(frame)); },
      onClose(error) { fail(error.message); },
    });
    if (ended || native.closed) throw new Error("Hub native session ended during connection");
    const controller = new AbortController();
    if (!(await bridge.waitForExtensionConnection(controller.signal, 10_000))) {
      throw new Error("Hub browser inventory did not arrive");
    }
    if (ended) throw new Error("Hub native session ended during inventory");
  } catch (error) {
    fail("Hub CDP connection failed");
    native?.close();
    throw error;
  }
  const openTransport = (): ConnectOverCDPTransport & PreparedDownloadTransport => {
    if (ended || closing) throw new Error("Hub CDP adapter unavailable");
    const queued: object[] = [];
    let listener: ConnectOverCDPTransport["onmessage"];
    let closed = false;
    let cleanup: Promise<void> | undefined;
    let closeListener: ConnectOverCDPTransport["onclose"];
    let closeReason: string | undefined;
    const notifyClose = (reason: string) => {
      closeReason = reason;
      closeListener?.(reason);
    };
    const transport: ConnectOverCDPTransport & PreparedDownloadTransport = {
      async armDownloadCapture(targetId, signal, onError) {
        if (closed || ended || closing) throw new Error("Hub download transport closed");
        return await client.armDownloadCapture(targetId, signal, onError);
      },
      send(message) {
        if (closed || ended) throw new Error("Hub CDP transport closed");
        client.onMessage(JSON.stringify(message));
      },
      close() {
        if (cleanup) return cleanup;
        if (closed) return;
        closed = true;
        transports.delete(transport);
        cleanup = client.onClose().finally(() => {
          cleanups.delete(cleanup!);
          notifyClose("Hub CDP transport closed");
        });
        cleanups.add(cleanup);
        return cleanup;
      },
      get onclose() { return closeListener; },
      set onclose(value) {
        closeListener = value;
        if (value && closeReason !== undefined) value(closeReason);
      },
      get onmessage() { return listener; },
      set onmessage(value) {
        listener = value;
        if (listener) for (const message of queued.splice(0)) listener(message);
      },
    };
    const client = bridge.attachCdpClientSocket({
      send(raw) {
        if (closed || ended) return;
        const message = JSON.parse(raw) as object;
        if (listener) listener(message); else queued.push(message);
      },
      close(_code, reason) {
        if (closed) return;
        closed = true;
        transports.delete(transport);
        const pending = client.onClose();
        cleanups.add(pending);
        void pending.finally(() => cleanups.delete(pending)).catch(() => {});
        notifyClose(reason ?? "Hub CDP transport closed");
      },
    });
    transports.add(transport);
    return transport;
  };
  return {
    bridge,
    get closed() { return ended || closing !== undefined; },
    openTransport,
    close(): Promise<void> {
      closing ??= (async () => {
        try {
          await Promise.all([...transports].map((transport) => transport.close()));
          await Promise.all([...cleanups]);
        }
        finally { fail("Hub CDP adapter closed"); }
      })();
      return closing;
    },
  };
}
