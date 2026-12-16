import type { Browser } from "playwright-core";
import { connectOverCdpTransport } from "../pw-session-cdp-transport.js";
import type { RelayOperationReference } from "./owner-client.js";
import { getBorrowedRelayCdpAccess, type PreparedRelayAccess } from "./relay-access.js";

// Navigation recovery gets its own reference-bound connection. DOM references remain
// on the ordinary cached Page/Frame and are never copied into this operation cache.
const operationConnections = new WeakMap<RelayOperationReference, Promise<Browser>>();

export async function closeRelayOperationConnection(
  reference: RelayOperationReference,
): Promise<void> {
  const pending = operationConnections.get(reference);
  if (!pending) {
    return;
  }
  try { await (await pending).close(); }
  finally {
    if (operationConnections.get(reference) === pending) operationConnections.delete(reference);
  }
}

export async function connectRelayBrowser(
  relay: PreparedRelayAccess,
  cdpUrl: string,
  reference?: RelayOperationReference,
): Promise<Browser> {
  const existing = reference && operationConnections.get(reference);
  if (existing) {
    const browser = await existing;
    try {
      relay.client.assertCurrent();
      if (getBorrowedRelayCdpAccess(cdpUrl) !== relay || !(await reference.resolve())) {
        throw new Error("Captured relay connection was superseded");
      }
      return browser;
    } catch (error) {
      await closeRelayOperationConnection(reference);
      throw error;
    }
  }
  const pending = (async () => {
    const transport = await (reference ? reference.openTransport() : relay.client.openTransport());
    const browser = await connectOverCdpTransport(cdpUrl, {
      timeout: 5_000,
      headers: {},
      preparedTransport: transport,
    });
    try {
      if (
        getBorrowedRelayCdpAccess(cdpUrl) !== relay ||
        (reference && !(await reference.resolve()))
      ) {
        throw new Error("Captured relay connection was superseded");
      }
      return browser;
    } catch (error) {
      await browser.close();
      throw error;
    }
  })();
  if (reference) {
    operationConnections.set(reference, pending);
    void pending.catch(() => {
      if (operationConnections.get(reference) === pending) operationConnections.delete(reference);
    });
  }
  return await pending;
}
