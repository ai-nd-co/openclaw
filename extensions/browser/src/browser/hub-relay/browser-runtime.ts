import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { closeRelayOperationConnection } from "../extension-relay/owner-playwright.js";
import type { RelayOperationReference } from "../extension-relay/owner-client.js";
import { pwAi } from "../pw-ai.js";
import { connectHubBrowserAccess } from "./browser-access.js";

/** Keeps the existing engine and its refs/cache within one authenticated Hub lease. */
export async function createHubBrowserRuntime(
  options: Parameters<typeof connectHubBrowserAccess>[0],
  assertProfileCurrent: () => void = () => {},
  runtimeOptions: { ssrfPolicy?: SsrFPolicy } = {},
) {
  const access = await connectHubBrowserAccess(options, assertProfileCurrent);
  const operationOptions = Object.freeze({
    cdpUrl: access.cdpUrl,
    ssrfPolicy: runtimeOptions.ssrfPolicy ?? {},
    browserFilesystemLocal: false as const,
    uploadPathsFallbackOnPayloadLimit: false as const,
  });
  const references = new Set<RelayOperationReference>();
  let closing: Promise<void> | undefined;
  const assertCurrent = () => {
    if (closing) throw new Error("Hub browser runtime is closing");
    access.client.assertCurrent();
  };
  try {
    assertCurrent();
    return {
      cdpUrl: access.cdpUrl,
      // Preserve the exact engine object: callers pass cdpUrl and original options.
      actions: pwAi,
      operationOptions,
      options<T extends object>(input: T): Omit<T, keyof typeof operationOptions> & typeof operationOptions {
        assertCurrent();
        // Transport context belongs to this lease. The original upload converter
        // sees remote filesystem semantics and never falls back to browser paths.
        return { ...input, ...operationOptions };
      },
      tabs() { assertCurrent(); return access.tabs(); },
      async capture(targetId: string, assertOperationCurrent?: () => void) {
        assertCurrent();
        const reference = await access.client.capture(targetId, assertOperationCurrent);
        try { assertCurrent(); }
        catch (error) { await reference.release(); throw error; }
        references.add(reference);
        return reference;
      },
      close(): Promise<void> {
        closing ??= (async () => {
          // Retire original engine connections while the authenticated native lease
          // is live. Always release native resources, even after cleanup failure.
          try {
            const results = await Promise.allSettled([
              pwAi.closePlaywrightBrowserConnection({ cdpUrl: access.cdpUrl }),
              ...[...references].map((reference) => closeRelayOperationConnection(reference)),
            ]);
            const failed = results.find((result) => result.status === "rejected");
            if (failed?.status === "rejected") throw failed.reason;
          } finally {
            references.clear();
            await access.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await access.close();
    throw error;
  }
}
