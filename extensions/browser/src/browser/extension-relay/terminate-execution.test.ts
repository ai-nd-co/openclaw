import type { ConnectOverCDPTransport } from "playwright-core";
import { expect, it, vi, onTestFinished } from "vitest";
import { registerPreparedRelayCdpAccess } from "./relay-access.js";
import { terminatePreparedExecution } from "./terminate-execution.js";

function fixture() {
  const cdpUrl = "hub+cdp://cancel-test";
  let valid = true;
  let attached: (() => void) | undefined;
  const methods: string[] = [];
  const transport: ConnectOverCDPTransport = {
    send(message) {
      const command = message as { id: number; method: string; params?: { targetId?: string }; sessionId?: string };
      methods.push(command.method);
      if (command.method === "Target.attachToTarget") {
        expect(command.params?.targetId).toBe("native-target"); attached?.();
      }
      if (command.method === "Runtime.terminateExecution") expect(command.sessionId).toBe("cancel-session");
      queueMicrotask(() => transport.onmessage?.({ id: command.id,
        result: command.method === "Target.attachToTarget" ? { sessionId: "cancel-session" } : {} }));
    },
    close: vi.fn(async () => {}),
  };
  const assertCurrent = () => { if (!valid) throw new Error("Hub grant revoked"); };
  const reference = { resolve: vi.fn(async () => "native-target"), release: vi.fn(async () => {}),
    openTransport: vi.fn(async () => transport) };
  const capture = vi.fn(async (_target: string, assertOperationCurrent?: () => void) => {
    assertCurrent(); assertOperationCurrent?.(); return reference;
  });
  const access = { ownership: "hub" as const, tabs: () => [], client: { get connected() { return valid; },
    assertCurrent, capture, openTransport: async () => transport,
    status: async () => ({ ready: true, identity: null, generation: 1, allowLegacyAuth: false }) }, close: async () => {} };
  const unregister = registerPreparedRelayCdpAccess(cdpUrl, access);
  onTestFinished(unregister);
  return { cdpUrl, access, reference, transport, methods, capture, unregister,
    revokeAfterAttach() { attached = () => { valid = false; }; },
    changeTargetAfterAttach() { attached = () => { reference.resolve.mockResolvedValue("replacement"); }; } };
}

it("terminates only the captured target and awaits logical/native transport cleanup", async () => {
  const f = fixture();
  await terminatePreparedExecution(f.access, { cdpUrl: f.cdpUrl, targetId: "native-target", isCurrent: () => true });
  expect(f.methods).toEqual(["Target.attachToTarget", "Runtime.terminateExecution", "Target.detachFromTarget"]);
  expect(f.capture).toHaveBeenCalledWith("native-target", expect.any(Function));
  expect(f.transport.close).toHaveBeenCalledOnce();
  expect(f.reference.release).toHaveBeenCalledOnce();
});

it("does not terminate after grant revocation, while still releasing the owned stream", async () => {
  const f = fixture(); f.revokeAfterAttach();
  await expect(terminatePreparedExecution(f.access, { cdpUrl: f.cdpUrl, targetId: "native-target", isCurrent: () => true })).rejects.toThrow("revoked");
  expect(f.methods).toEqual(["Target.attachToTarget"]);
  expect(f.transport.close).toHaveBeenCalledOnce();
  expect(f.reference.release).toHaveBeenCalledOnce();
});

it("does not terminate a replaced target and drains logical detach", async () => {
  const f = fixture(); f.changeTargetAfterAttach();
  await expect(terminatePreparedExecution(f.access, { cdpUrl: f.cdpUrl, targetId: "native-target", isCurrent: () => true })).rejects.toThrow("target changed");
  expect(f.methods).toEqual(["Target.attachToTarget", "Target.detachFromTarget"]);
  expect(f.reference.release).toHaveBeenCalledOnce();
});

it("does not open transport after the prepared lease was unregistered", async () => {
  const f = fixture(); f.unregister();
  await expect(terminatePreparedExecution(f.access, { cdpUrl: f.cdpUrl, targetId: "native-target", isCurrent: () => true })).rejects.toThrow("superseded");
  expect(f.methods).toEqual([]);
});
