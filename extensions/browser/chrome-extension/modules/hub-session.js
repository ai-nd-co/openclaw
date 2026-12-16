import { parseHubCommandCounter } from "./hub-command-id.js";
import { HUB_NATIVE_FRAME_MAX_BYTES, HUB_WIRE_BUFFER_MAX_BYTES } from "./hub-wire-limits.js";
// Commands carry absolute deadlines from the agent's clock. A browser clock that
// lags it sees a 30 s deadline as slightly more than 30 s away. Accept that skew,
// then clamp: local work never runs past the agent's deadline as this clock sees
// it, nor more than the 30 s command budget.
export const HUB_COMMAND_BUDGET_MS = 30_000;
export const HUB_CLOCK_SKEW_ALLOWANCE_MS = 30_000;
// Called only for frames from the authenticated device connection. The relay owns
// grants; local ownership/deadline checks guard the final chrome.debugger effect.
export function createHubSession({ browserId, send, createNativeSession, validateCommand,
  inventory, now = Date.now }) {
  let active = null;
  let stopped = false;
  let lastEpoch = 0;
  let cleanup = Promise.resolve();
  let dispatching = 0;
  const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const current = (session) => active === session && !stopped;
  const identifiers = (session) => ({ browserId, sessionId: session.sessionId, epoch: session.epoch });
  const emit = (session, frame) => {
    if (current(session)) send({ v: 1, ...identifiers(session), ...frame });
  };
  const retire = (session, acknowledge) => {
    if (!session) return cleanup;
    if (active === session) active = null;
    session.pending.clear(); session.pendingBytes = 0;
    // retire() closes its own native admission synchronously before awaiting drain.
    cleanup = Promise.all([cleanup, session.native?.retire()]).then(() => {
      if (acknowledge) send({ v: 1, type: "session.cleaned", ...identifiers(session) });
    });
    return cleanup;
  };
  const event = (frame) => {
    const session = active;
    if (!session || !current(session)) return;
    if (bytes(frame) > HUB_NATIVE_FRAME_MAX_BYTES) throw new Error("Hub event requires resynchronization");
    emit(session, { type: "event", eventSeq: ++session.eventSeq, frame });
  };
  return {
    event,
    get actor() { return active?.actor ?? null; },
    /** Admitted commands still awaiting their reply and within their deadline. */
    get inFlight() {
      // Native work may outlive its command deadline, so unsettled dispatches count too.
      if (!active) return dispatching;
      const at = now();
      let count = 0;
      for (const command of active.pending.values()) if (at < command.deadline) count++;
      return Math.max(count, dispatching);
    },
    async stop() {
      const session = active;
      stopped = true;
      active = null;
      if (session) send({ v: 1, type: "stopped", ...identifiers(session) });
      await retire(session, true);
    },
    resume() { stopped = false; },
    disconnect() { return retire(active, false); },
    async receive(frame) {
      if (frame.v !== 1 || frame.browserId !== browserId) throw new Error("Foreign Hub session frame");
      if (frame.type === "session.start") {
        if (stopped || active || !Number.isSafeInteger(frame.epoch) || frame.epoch <= lastEpoch ||
            typeof frame.sessionId !== "string" || !frame.sessionId ||
            !Number.isSafeInteger(frame.grantVersion) || frame.grantVersion < 1 ||
            typeof frame.actor?.machineId !== "string" || typeof frame.actor?.agent !== "string") {
          throw new Error("Hub session cannot start");
        }
        // Reserve the epoch before awaiting cleanup, so concurrent starts fail closed.
        lastEpoch = frame.epoch;
        const session = { ...frame, pending: new Map(), pendingBytes: 0, lastCommandCounter: 0, eventSeq: 0, lastSeq: 0, native: null };
        active = session;
        await cleanup;
        if (!current(session)) return;
        session.native = createNativeSession({
          isCurrent: () => current(session),
          captureCommandAuthority(message) {
            const command = session.pending.get(message.seq);
            return () => current(session) && session.pending.get(message.seq) === command &&
              Boolean(command) && now() < command.deadline;
          },
          captureCommandAdmission(message) {
            const command = session.pending.get(message.seq);
            return () => current(session) && session.pending.get(message.seq) === command &&
              Boolean(command) && now() < command.admissionDeadline;
          },
          send(message) {
            if (message.type !== "result" && message.type !== "error") return;
            const command = session.pending.get(message.seq);
            if (!command || !current(session)) return;
            session.pending.delete(message.seq); session.pendingBytes -= command.bytes;
            const response = message.type === "result" ? { result: message.result ?? {} } :
              { error: { code: "native_error", message: String(message.message).slice(0, 2048) } };
            const payload = { type: "result", commandId: command.commandId, ...response };
            emit(session, bytes({ v: 1, ...identifiers(session), ...payload }) <= HUB_NATIVE_FRAME_MAX_BYTES ? payload :
              { type: "result", commandId: command.commandId, error: { code: "response_too_large", message: "Native response exceeds limit" } });
          },
        });
        emit(session, { type: "session.started" });
        const hello = await inventory();
        if (current(session)) event(hello);
        return;
      }
      const session = active;
      if (!session || frame.sessionId !== session.sessionId || frame.epoch !== session.epoch) {
        throw new Error("Stale Hub session frame");
      }
      if (frame.type === "session.end") return retire(session, true);
      if (frame.type !== "command" || frame.grantVersion !== session.grantVersion ||
          frame.actor?.machineId !== session.actor.machineId || frame.actor?.agent !== session.actor.agent ||
          frame.method !== "relay.command" || !session.native ||
          typeof frame.commandId !== "string" || !frame.commandId ||
          !Number.isSafeInteger(frame.params?.seq) || frame.params.seq < 1 ||
          !validateCommand(frame.params) || bytes(frame) > HUB_NATIVE_FRAME_MAX_BYTES) {
        throw new Error("Invalid Hub command");
      }
      const counter = parseHubCommandCounter(session.sessionId, frame.commandId);
      if (counter <= session.lastCommandCounter) throw new Error("Duplicate or regressing Hub command");
      session.lastCommandCounter = counter;
      const reject = (code) => emit(session, { type: "result", commandId: frame.commandId,
        error: { code, message: code } });
      const receivedAt = now();
      if (!Number.isSafeInteger(frame.deadline) || frame.deadline <= receivedAt ||
          frame.deadline > receivedAt + HUB_COMMAND_BUDGET_MS + HUB_CLOCK_SKEW_ALLOWANCE_MS) {
        return reject("deadline_exceeded");
      }
      if (!Number.isSafeInteger(frame.admissionDeadline) || frame.admissionDeadline > frame.deadline ||
          frame.admissionDeadline <= receivedAt) return reject("admission_expired");
      const deadline = Math.min(frame.deadline, receivedAt + HUB_COMMAND_BUDGET_MS);
      const admissionDeadline = Math.min(frame.admissionDeadline, deadline);
      const commandBytes = bytes(frame);
      if (session.pendingBytes + commandBytes > HUB_WIRE_BUFFER_MAX_BYTES) return reject("browser_busy");
      if (session.pending.size >= 16) return reject("browser_busy");
      if (frame.params.seq <= session.lastSeq) {
        throw new Error("Duplicate Hub command");
      }
      session.lastSeq = frame.params.seq;
      session.pending.set(frame.params.seq, { commandId: frame.commandId, deadline,
        admissionDeadline, bytes: commandBytes });
      session.pendingBytes += commandBytes;
      dispatching++;
      try { await session.native.dispatch(frame.params); } finally { dispatching--; }
    },
  };
}
