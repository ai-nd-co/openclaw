import type { ConnectOverCDPTransport } from "playwright-core";
import type { RelayOperationReference, RelayOwnerClient } from "./owner-client.js";
import type { RelayOwnerStatus } from "./owner-protocol.js";
import type { RelayTabInfo } from "./relay-protocol.js";
import type { ExtensionRelayHandle } from "./relay-server.js";

/** Prepared authenticated access; no discovery endpoint or listener credentials. */
export interface PreparedRelayClient {
  readonly connected: boolean;
  assertCurrent(): void;
  status(timeoutMs?: number): Promise<RelayOwnerStatus>;
  capture(targetId: string, assertOperationCurrent?: () => void): Promise<RelayOperationReference>;
  openTransport(): Promise<ConnectOverCDPTransport>;
}

export type HubBrowserAccess = {
  ownership: "hub";
  tabs(): Array<RelayTabInfo & { id: string; type: string }>;
  client: PreparedRelayClient;
  close: () => Promise<void>;
};

export type BorrowedRelayAccess = {
  ownership: "borrowed";
  port: number;
  token: string;
  /** The requesting profile's policy; the listener's policy is never changed. */
  allowLegacyAuth: boolean;
  client: RelayOwnerClient;
  close: () => Promise<void>;
};
export type PreparedRelayAccess = BorrowedRelayAccess | HubBrowserAccess;
export type ExtensionRelayResource = ExtensionRelayHandle | BorrowedRelayAccess | HubBrowserAccess;

// Prepared by the profile lifecycle only. This registry never discovers keys or listeners.
const borrowedCdpAccess = new Map<string, PreparedRelayAccess>();

export function registerBorrowedRelayCdpAccess(
  cdpUrl: string,
  relay: BorrowedRelayAccess,
): () => void {
  return registerPreparedRelayCdpAccess(cdpUrl, relay);
}

export function registerPreparedRelayCdpAccess(
  cdpUrl: string,
  relay: PreparedRelayAccess,
): () => void {
  const key = cdpUrl.replace(/\/$/u, "");
  borrowedCdpAccess.set(key, relay);
  return () => {
    if (borrowedCdpAccess.get(key) === relay) {
      borrowedCdpAccess.delete(key);
    }
  };
}

export function getBorrowedRelayCdpAccess(cdpUrl: string): PreparedRelayAccess | undefined {
  const relay = borrowedCdpAccess.get(cdpUrl.replace(/\/$/u, ""));
  relay?.client.assertCurrent();
  return relay;
}

export function isPreparedRelayAccessCurrent(cdpUrl: string, access: PreparedRelayAccess): boolean {
  return borrowedCdpAccess.get(cdpUrl.replace(/\/$/u, "")) === access;
}
