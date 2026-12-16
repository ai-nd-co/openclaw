import { canonicalHubOrigin } from "./hub-installation-proof.js";
import { parseStrictJsonObject } from "./strict-json.js";

export function createHubHttp({ origin, isCurrent, fetchImpl = globalThis.fetch, headers = {} }) {
  const canonical = canonicalHubOrigin(origin);
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("Hub request was retired");
  };
  return async (path, body) => {
    if (!path.startsWith("/api/browser/") || /[?#\\]/u.test(path)) throw new Error("Invalid Hub device route");
    assertCurrent();
    // The last path segment ("challenge", "tickets", "redeem") lets callers tell which step failed.
    const route = path.slice(path.lastIndexOf("/") + 1);
    let response;
    try {
      response = await fetchImpl(`${canonical}${path}`, {
        // Redirects are refused, as an HTTP answer (not a transport failure): manual mode
        // yields the 3xx (or an opaque status-0 redirect) without following it.
        method: "POST", credentials: "omit", redirect: "manual", cache: "no-store",
        headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      // No HTTP answer at all (DNS, connection, TLS, timeout).
      if (error && typeof error === "object") Object.assign(error, { hubTransport: true, hubRoute: route });
      throw error;
    }
    assertCurrent();
    if (!response.ok) {
      // Status (and the Hub's short error code, when it sent one): callers decide whether
      // a rejection is permanent (4xx), transient, or means a wrong Hub address.
      const error = new Error("Hub device request was not authorized");
      error.status = response.status;
      error.hubRoute = route;
      // Only a refused proof's code matters (alias failover); other bodies are not read.
      if (response.status === 403 && route === "tickets") {
        const code = await errorCode(response);
        assertCurrent();
        if (code) error.hubError = code;
      }
      throw error;
    }
    const reader = response.body.getReader();
    let size = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        assertCurrent();
        if (done) break;
        size += value.byteLength;
        if (size > 8 * 1024) throw new Error("Hub response exceeds limit");
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    assertCurrent();
    const value = parseStrictJsonObject(text);
    if (!value) throw new Error("Invalid Hub response");
    return value;
  };
}

// Reads at most 1 KiB of a refused response for agent-hub's {"error":"<code>"}; anything else yields null.
async function errorCode(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return null;
  try {
    let text = "";
    let size = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) return null;
      text += decoder.decode(value, { stream: true });
    }
    const code = parseStrictJsonObject(text + decoder.decode())?.error;
    return typeof code === "string" && /^[a-z_]{1,64}$/u.test(code) ? code : null;
  } catch { return null; } finally {
    await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
}
