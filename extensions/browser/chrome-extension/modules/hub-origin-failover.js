// Hub address aliases (v0.5.4). One Hub can be served under several packaged names
// (hub-origins.json); its installation proof is bound to the one origin the Hub is
// configured with. A paired browser connects with its stored origin and, only when
// that origin is unreachable or rejects the proof, tries the other packaged names with
// the same browserId and key. An alias that accepts the proof becomes the stored origin.
import { canonicalHubOrigin } from "./hub-installation-proof.js";
import { hasExactKeys, parseStrictJsonObject } from "./strict-json.js";

export const HUB_ORIGINS_FILE = "hub-origins.json";
// A sweep costs one device challenge per name and agent-hub allows 3 per browser per
// 30 s, so a full sweep fits in a fresh window (a 429 ends the sweep; backoff retries).
const MAX_ORIGINS = 3;

function originList(value) {
  if (!Array.isArray(value) || value.length > MAX_ORIGINS) return null;
  try {
    const origins = value.map((origin) => {
      // No wildcard host: the builder turns these into host_permissions match patterns.
      if (typeof origin !== "string" || canonicalHubOrigin(origin) !== origin || origin.includes("*")) throw new Error("noncanonical");
      return origin;
    });
    return new Set(origins).size === origins.length ? origins : null;
  } catch { return null; }
}

/**
 * Parses hub-origins.json ({hubOrigins, relayOrigins}, first = primary); null when malformed.
 * Empty lists (a build without aliases) mean no failover; the file is always shipped so an
 * in-place update replaces an older list.
 */
export function parseHubOrigins(text) {
  if (typeof text !== "string" || text.length > 4096) return null;
  const value = parseStrictJsonObject(text);
  if (!value || !hasExactKeys(value, ["hubOrigins", "relayOrigins"])) return null;
  const hubOrigins = originList(value.hubOrigins);
  const relayOrigins = originList(value.relayOrigins);
  if (!hubOrigins || !relayOrigins || (!hubOrigins.length && relayOrigins.length)) return null;
  return { hubOrigins, relayOrigins };
}

/** Reads the packaged alias list; a missing or malformed file means no failover. */
export async function readPackagedHubOrigins({ fetchImpl = globalThis.fetch,
  getURL = (path) => chrome.runtime.getURL(path) } = {}) {
  try {
    const response = await fetchImpl(getURL(HUB_ORIGINS_FILE), { cache: "no-store" });
    if (!response?.ok) return null;
    return parseHubOrigins(await response.text());
  } catch { return null; }
}

/**
 * Origins to try, in order: the stored one, then every other packaged alias that this
 * browser has not already moved away from. A stored origin outside the list (manual
 * pairing with another Hub) gets no alternative.
 */
export function hubOriginCandidates(record, aliases) {
  const stored = record?.hubOrigin;
  if (!Array.isArray(aliases) || !aliases.includes(stored)) return [stored];
  const retired = Array.isArray(record.retiredHubOrigins) ? record.retiredHubOrigins : [];
  return [stored, ...aliases.filter((origin) => origin !== stored && !retired.includes(origin))];
}

/**
 * True when an attempt failed in a way that means "this is not the Hub's current name":
 * the request never got an HTTP answer (DNS, TCP, TLS, timeout), or the Hub refused the
 * installation proof (agent-hub answers an audience mismatch with 403
 * {"error":"device_not_authorized"} on the tickets call). Every other answer, including
 * other 403 codes, rate limits, server errors and malformed answers, is not.
 */
export function isWrongHubOrigin(error) {
  if (error?.hubTransport === true) return true;
  return error?.status === 403 && error.hubRoute === "tickets" && error.hubError === "device_not_authorized";
}

const describe = (error) => error?.hubTransport ? "unreachable" :
  typeof error?.status === "number" ? `HTTP ${error.status}${error.hubError ? ` ${error.hubError}` : ""}` : "failed";

/**
 * Connects with the stored origin, falling over along hubOriginCandidates at most once
 * per alias. connect(origin) resolves once the Hub at that origin accepted the proof;
 * migrate(from, to) then rewrites the stored origin. The rewrite is started, not awaited:
 * the caller must take ownership of the returned socket before any of its events run.
 * A failed rewrite keeps the connection and the next attempt fails over again.
 * Returns the connection; `saved` (tests) settles when the rewrite has finished.
 */
export async function connectWithHubOriginFailover({ record, aliases, connect, migrate,
  isCurrent = () => true, log = console, saved = () => {} }) {
  const candidates = hubOriginCandidates(record, aliases);
  for (let index = 0; ; index++) {
    const origin = candidates[index];
    let result;
    try {
      result = await connect(origin);
    } catch (error) {
      const next = candidates[index + 1];
      if (next === undefined || !isWrongHubOrigin(error) || !isCurrent()) throw error;
      log.warn?.(`Agent Hub Browser: ${origin} ${describe(error)}; trying ${next}`);
      continue;
    }
    // A retired attempt saves nothing; the next one fails over again.
    if (index > 0 && isCurrent()) {
      saved(Promise.resolve().then(() => migrate(record.hubOrigin, origin)).then(
        () => log.warn?.(`Agent Hub Browser: Hub accepted this browser at ${origin}; pairing moved from ${record.hubOrigin}`),
        () => log.warn?.(`Agent Hub Browser: connected at ${origin} but could not save it; the next connect retries`)));
    }
    return result;
  }
}
