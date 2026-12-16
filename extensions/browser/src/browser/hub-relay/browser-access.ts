import { randomUUID } from "node:crypto";
import type { ConnectOverCDPTransport } from "playwright-core";
import type { RelayOperationReference } from "../extension-relay/owner-client.js";
import {
  isPreparedRelayAccessCurrent,
  registerPreparedRelayCdpAccess,
  type HubBrowserAccess,
} from "../extension-relay/relay-access.js";
import { connectHubCdpAdapter } from "./cdp-adapter.js";

type HubCdpAdapter = Awaited<ReturnType<typeof connectHubCdpAdapter>>;

/** The profile owns this resource and must close it on replacement or retirement. */
export function registerHubBrowserAccess(
  cdpUrl: string,
  adapter: HubCdpAdapter,
  assertProfileCurrent: () => void,
): HubBrowserAccess {
  let retired = false;
  let closing: Promise<void> | undefined;
  const generation = adapter.bridge.extensionGeneration;
  const identity = adapter.bridge.identity;
  const references = new Set<RelayOperationReference>();
  const assertLease = () => {
    if (retired || !isPreparedRelayAccessCurrent(cdpUrl, access) || adapter.closed || !adapter.bridge.extensionConnected ||
        adapter.bridge.extensionGeneration !== generation || adapter.bridge.identity !== identity) {
      throw new Error("Hub browser profile lease is no longer current");
    }
  };
  const assertCurrent = () => { assertProfileCurrent(); assertLease(); };
  const access: HubBrowserAccess = {
    ownership: "hub",
    tabs() {
      assertCurrent();
      return adapter.bridge.devtoolsTargetDescriptors();
    },
    client: {
      get connected() {
        try { assertCurrent(); return true; } catch { return false; }
      },
      assertCurrent,
      async status() {
        assertCurrent();
        return { ready: true, identity, generation, allowLegacyAuth: false };
      },
      async openTransport() {
        assertCurrent();
        return guardedTransport();
      },
      async capture(targetId, assertOperationCurrent = () => {}) {
        assertCurrent();
        assertOperationCurrent();
        const captured = adapter.bridge.captureOperationTarget(targetId);
        let released = false;
        const transports = new Set<ConnectOverCDPTransport>();
        const assertReference = () => {
          assertCurrent();
          assertOperationCurrent();
          if (released || !captured?.isCurrent()) throw new Error("Hub browser operation target is no longer current");
        };
        const reference: RelayOperationReference = {
          async resolve() { assertReference(); return captured?.(); },
          async openTransport() {
            assertReference();
            const transport = guardedTransport(assertReference);
            transports.add(transport);
            return transport;
          },
          async release() {
            if (released) return;
            released = true;
            references.delete(reference);
            await Promise.all([...transports].map((transport) => transport.close()));
            transports.clear();
          },
        };
        references.add(reference);
        return reference;
      },
    },
    close() {
      retired = true;
      unregister();
      closing ??= (async () => {
        try { await Promise.all([...references].map((reference) => reference.release())); }
        finally { await adapter.close(); }
      })();
      return closing;
    },
  };
  // Do not use the registry getter in assertCurrent: that getter itself checks admission.
  const unregister = registerPreparedRelayCdpAccess(cdpUrl, access);
  function guardedTransport(assertOperation: () => void = () => {}) {
    assertCurrent();
    assertOperation();
    const transport = adapter.openTransport();
    const arm = transport.armDownloadCapture.bind(transport);
    transport.armDownloadCapture = async (targetId, signal, onError) => {
      assertCurrent(); assertOperation(); signal.throwIfAborted();
      const pending = new AbortController();
      let release: (() => Promise<void>) | undefined;
      try {
        release = await arm(targetId, AbortSignal.any([signal, pending.signal]), onError ? (error) => {
          try { assertCurrent(); assertOperation(); } catch { return; }
          onError(error);
        } : undefined);
        assertCurrent(); assertOperation(); signal.throwIfAborted();
        return release;
      } catch (error) {
        pending.abort(error);
        await release?.();
        throw error;
      }
    };
    const send = transport.send.bind(transport);
    transport.send = (message) => {
      const method = (message as { method?: unknown }).method;
      if (method === "Browser.close" || method === "Target.detachFromTarget") {
        // These are client-local bridge cleanup operations on this already-open
        // transport. The original bridge validates its own logical session IDs.
        // Profile cancellation must not prevent cleanup of the handle it retired.
        assertLease();
      } else {
        assertCurrent();
        assertOperation();
      }
      send(message);
    };
    return transport;
  }
  return access;
}

export async function connectHubBrowserAccess(
  options: Parameters<typeof connectHubCdpAdapter>[0],
  assertProfileCurrent: () => void,
): Promise<HubBrowserAccess & { cdpUrl: string }> {
  assertProfileCurrent();
  const cdpUrl = `hub+cdp://${randomUUID()}`;
  const adapter = await connectHubCdpAdapter(options);
  try {
    assertProfileCurrent();
    return Object.assign(registerHubBrowserAccess(cdpUrl, adapter, assertProfileCurrent), { cdpUrl });
  } catch (error) {
    await adapter.close();
    throw error;
  }
}
