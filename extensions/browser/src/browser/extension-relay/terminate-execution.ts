import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isPreparedRelayAccessCurrent, type PreparedRelayAccess } from "./relay-access.js";

export async function terminatePreparedExecution(
  relay: PreparedRelayAccess,
  opts: { cdpUrl: string; targetId: string; isCurrent: () => boolean },
): Promise<void> {
  const assertCurrent = () => {
    if (!opts.isCurrent() || !isPreparedRelayAccessCurrent(opts.cdpUrl, relay)) {
      throw new Error("Execution cancellation target was superseded");
    }
    relay.client.assertCurrent();
  };
  assertCurrent();
  const reference = await relay.client.capture(opts.targetId, assertCurrent);
  try {
    assertCurrent();
    const targetId = await reference.resolve();
    assertCurrent();
    if (!targetId) return;
    const transport = await reference.openTransport();
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
    let sequence = 0;
    transport.onmessage = (message) => {
      const response = message as { id?: number; result?: unknown; error?: { message?: string } };
      const request = response.id === undefined ? undefined : pending.get(response.id);
      if (!request || response.id === undefined) return;
      pending.delete(response.id); clearTimeout(request.timer);
      if (response.error) request.reject(new Error(response.error.message ?? "Execution cancellation failed"));
      else request.resolve(response.result);
    };
    transport.onclose = () => {
      for (const request of pending.values()) {
        clearTimeout(request.timer); request.reject(new Error("Execution cancellation transport closed"));
      }
      pending.clear();
    };
    const send = (method: string, params?: Record<string, unknown>, sessionId?: string) => {
      assertCurrent();
      return new Promise<unknown>((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id); reject(new Error("Execution cancellation command timed out"));
        }, 1500);
        pending.set(id, { resolve, reject, timer });
        try { transport.send({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) }); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    };
    let sessionId: string | undefined;
    try {
      assertCurrent();
      const attached = await send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId?: unknown };
      sessionId = normalizeOptionalString(attached?.sessionId);
      if (!sessionId) throw new Error("Execution cancellation session unavailable");
      assertCurrent();
      if (await reference.resolve() !== targetId) throw new Error("Execution cancellation target changed");
      assertCurrent();
      await send("Runtime.terminateExecution", undefined, sessionId);
    } finally {
      try {
        if (sessionId) await send("Target.detachFromTarget", { sessionId }).catch(() => {});
      } finally {
        await transport.close();
      }
    }
  } finally {
    await reference.release();
  }
}

