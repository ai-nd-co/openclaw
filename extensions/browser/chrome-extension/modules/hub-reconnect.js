// Reconnect pacing for the Hub device socket. Full jitter keeps many browsers
// from reconnecting in step after a relay restart; the cap bounds an outage wait.
export const HUB_RECONNECT_BASE_MS = 1_000;
export const HUB_RECONNECT_MAX_MS = 60_000;

export function createHubBackoff({ random = Math.random, now = Date.now,
  baseMs = HUB_RECONNECT_BASE_MS, maxMs = HUB_RECONNECT_MAX_MS } = {}) {
  let failures = 0;
  let notBefore = 0;
  return {
    /** Records a failed or lost connection and returns the delay before the next attempt. */
    fail() {
      const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(failures, 16));
      failures += 1;
      // Never zero: a tight reconnect loop would hammer an unavailable Hub.
      const delay = Math.max(250, Math.round(random() * ceiling));
      notBefore = now() + delay;
      return delay;
    },
    reset() { failures = 0; notBefore = 0; },
    /** Milliseconds until an attempt is allowed; 0 when one may start now. */
    wait() { return Math.max(0, notBefore - now()); },
    get failures() { return failures; },
  };
}
