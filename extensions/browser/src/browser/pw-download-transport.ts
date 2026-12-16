import type { Browser, Page } from "playwright-core";
import { pageTargetInfo } from "./pw-session-page-target.js";

export type PreparedDownloadTransport = {
  armDownloadCapture(targetId: string, signal: AbortSignal, onError?: (error: Error) => void): Promise<() => Promise<void>>;
};
const transports = new WeakMap<Browser, PreparedDownloadTransport>();

/** Called by the existing CDP connector after the authenticated prepared wire connects. */
export function registerPreparedDownloadTransport(browser: Browser, transport: PreparedDownloadTransport): void {
  transports.set(browser, transport);
  for (const context of browser.contexts()) {
    context.on("page", bindPreparedDownloadPage);
    for (const page of context.pages()) bindPreparedDownloadPage(page);
  }
}

const pageArms = new WeakMap<object, (signal: AbortSignal, onError?: (error: Error) => void) => Promise<() => Promise<void>>>();

/** Bind actual Playwright Pages when the existing Page-state owner observes them. */
export function bindPreparedDownloadPage(page: Page): void {
  const browser = page.context().browser();
  const transport = browser && transports.get(browser);
  if (!transport) return;
  pageArms.set(page, async (signal, onError) => {
    signal.throwIfAborted();
    const target = await pageTargetInfo(page);
    signal.throwIfAborted();
    if (!target) throw new Error("Cannot arm a download without an exact native target identity");
    const release = await transport.armDownloadCapture(target.targetId, signal, onError);
    if (signal.aborted) { await release(); signal.throwIfAborted(); }
    return release;
  });
}

export async function armPreparedDownloadTransport(page: object, signal: AbortSignal, onError?: (error: Error) => void): Promise<(() => Promise<void>) | undefined> {
  return await pageArms.get(page)?.(signal, onError);
}
