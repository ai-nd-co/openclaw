import { canonicalHubOrigin } from "./hub-installation-proof.js";
import { createHubHttp } from "./hub-http.js";
import { hasExactKeys, parseStrictJsonObject } from "./strict-json.js";

export async function pairHubBrowser({ hubOrigin, code, label, store, isCurrent,
  fetchImpl = globalThis.fetch }) {
  const origin = canonicalHubOrigin(hubOrigin);
  if (typeof code !== "string" || !code.trim() || code.length > 128 ||
      typeof label !== "string" || !label.trim() || label.length > 80) {
    throw new Error("Enter the pairing code and a browser name");
  }
  const identity = await store.loadOrCreate();
  if (!isCurrent()) throw new Error("Hub pairing was retired");
  if (identity.browserId) throw new Error("This installation is already paired with a Hub browser");
  const post = createHubHttp({ origin, isCurrent, fetchImpl });
  // Never retry redemption automatically: a lost response may have consumed the code.
  const response = await post("/api/browser/pairings/redeem", {
    code: code.trim(), label: label.trim(), publicKeySpki: identity.publicKeySpki,
  });
  if (!hasExactKeys(response, ["browserId", "status"]) || response.status !== "pending") {
    throw new Error("Invalid Hub pairing response");
  }
  if (!isCurrent()) throw new Error("Hub pairing was retired");
  const registered = await store.saveRegistration({ browserId: response.browserId, hubOrigin: origin });
  return { browserId: registered.browserId, fingerprint: registered.fingerprint, status: "pending" };
}

const ENROLLMENT_KEY = /^[A-Za-z0-9_-]{43}$/u;
const validLabel = (label) => typeof label === "string" && Boolean(label.trim()) && label.length <= 80 &&
  !/[\x00-\x1f\x7f]/u.test(label);

/** Parses the optional packaged agent-hub.json; returns null when absent or malformed. */
export function parsePackagedHubConfig(text) {
  if (typeof text !== "string" || text.length > 4096) return null;
  const value = parseStrictJsonObject(text);
  if (!value || !(hasExactKeys(value, ["hubOrigin", "enrollmentKey"]) ||
      hasExactKeys(value, ["hubOrigin", "enrollmentKey", "label"]))) return null;
  if (typeof value.enrollmentKey !== "string" || !ENROLLMENT_KEY.test(value.enrollmentKey)) return null;
  const label = value.label ?? "Chrome";
  if (!validLabel(label)) return null;
  try {
    return { hubOrigin: canonicalHubOrigin(value.hubOrigin), enrollmentKey: value.enrollmentKey, label: label.trim() };
  } catch { return null; }
}

/** Reads agent-hub.json from the extension package. A missing file is the normal manual-pairing case. */
export async function readPackagedHubConfig({ fetchImpl = globalThis.fetch,
  getURL = (path) => chrome.runtime.getURL(path) } = {}) {
  let response;
  try {
    response = await fetchImpl(getURL("agent-hub.json"), { cache: "no-store" });
  } catch { return null; }
  if (!response.ok) return null;
  return parsePackagedHubConfig(await response.text());
}

/**
 * Registers this installation with a reusable enrollment key. The browser is approved
 * immediately. The caller paces retries; a lost response leaves an extra registration
 * the owner can revoke, never a consumed key.
 */
export async function enrollHubBrowser({ hubOrigin, enrollmentKey, label, store, isCurrent,
  fetchImpl = globalThis.fetch }) {
  const origin = canonicalHubOrigin(hubOrigin);
  if (typeof enrollmentKey !== "string" || !ENROLLMENT_KEY.test(enrollmentKey) || !validLabel(label)) {
    throw new Error("Invalid packaged Hub enrollment");
  }
  const identity = await store.loadOrCreate();
  if (!isCurrent()) throw new Error("Hub enrollment was retired");
  if (identity.browserId) throw new Error("This installation is already paired with a Hub browser");
  const post = createHubHttp({ origin, isCurrent, fetchImpl });
  const response = await post("/api/browser/pairings/redeem", {
    enrollmentKey, label: label.trim(), publicKeySpki: identity.publicKeySpki,
  });
  if (!hasExactKeys(response, ["browserId", "status", "relayId"]) || response.status !== "approved" ||
      typeof response.relayId !== "string") {
    throw new Error("Invalid Hub enrollment response");
  }
  if (!isCurrent()) throw new Error("Hub enrollment was retired");
  // An enrolled browser is meant to connect unattended, so registration and the
  // unstopped state land in one transaction; manual Stop still persists afterwards.
  const registered = await store.saveRegistration({ browserId: response.browserId, hubOrigin: origin, stopped: false });
  return { browserId: registered.browserId, status: "approved" };
}
