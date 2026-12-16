import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { RelayDownloadObserver, RelayDownloadResponse } from "./relay-downloads.js";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";

type PhysicalSender = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
type EventSender = (method: string, params: unknown) => void;
type PauseKind = "request" | "auth" | "response" | "buffered" | "stream";
type Pause = { nativeId: string; kind: PauseKind; pending?: Promise<unknown> };
type Lease = {
  owner: object;
  prefix: string;
  emit: EventSender;
  pauses: Map<string, Pause>;
  operations: Set<Promise<unknown>>;
  control: Promise<void>;
  acceptEvents: boolean;
};
type FetchState =
  | { kind: "idle" | "gone" }
  | { kind: "owned"; lease: Lease }
  | { kind: "releasing"; lease: Lease; reason: "disable" | "close"; done: Promise<void> }
  | { kind: "uncertain"; lease: Lease; error: unknown }
  | { kind: "retiring"; lease?: Lease };
type DownloadResponseEvent = Record<string, unknown> & { requestId: string; frameId: string; request: { url: string }; responseHeaders: unknown[] };
type DownloadClaim = { owner: object; observer: RelayDownloadObserver; refs: Map<object, ((error: Error) => void) | undefined> };
type DownloadPause = { nativeId: string; claim: DownloadClaim; canceled: boolean; opening?: Promise<[string, OwnedStream]>; stream?: [string, OwnedStream]; cleaning?: Promise<void> };
type OwnedStream = {
  owner: object;
  nativeHandle: string;
  readable: boolean;
  reading: boolean;
  closing?: Promise<unknown>;
};

const STREAM_PREFIX = "openclaw-fetch-stream:";
const REQUEST_STAGES = new Map<string, readonly PauseKind[]>([
  ["Fetch.continueRequest", ["request", "response", "buffered"]],
  ["Fetch.continueResponse", ["response", "buffered"]],
  ["Fetch.continueWithAuth", ["auth"]],
  ["Fetch.failRequest", ["request", "response", "buffered", "stream"]],
  ["Fetch.fulfillRequest", ["request", "response", "buffered", "stream"]],
  ["Fetch.getResponseBody", ["response", "buffered"]],
  ["Fetch.takeResponseBodyAsStream", ["response"]],
]);

/** One physical Fetch domain; exact logical-session objects own its exclusive lease. */
export class RelayFetch {
  private readonly instanceId = randomUUID();
  private nextLease = 0;
  private nextStream = 0;
  private state: FetchState = { kind: "idle" };
  private readonly streams = new Map<string, OwnedStream>();
  private readonly closedOwners = new WeakSet<object>();
  private download?: DownloadClaim;
  private readonly downloadPauses = new Map<string, DownloadPause>();
  private responseCaptureInstalled = false;
  private normalParams?: Record<string, unknown>;
  private configuration: Promise<void> = Promise.resolve();
  private retirement?: Promise<{ errors: unknown[] }>;

  // Integration must bind this sender to the exact physical attachment generation,
  // reject stale dispatch, and reject outstanding work when that generation ends.
  constructor(private readonly send: PhysicalSender) {}

  command(
    owner: object,
    emit: EventSender,
    method: string,
    params: unknown,
  ): Promise<unknown> | undefined {
    const input = asOptionalRecord(params);
    const handle = input?.handle;
    const ownedIO =
      (method === "IO.read" || method === "IO.close") &&
      typeof handle === "string" &&
      (handle.startsWith(STREAM_PREFIX) ||
        [...this.streams.values()].some((stream) => stream.nativeHandle === handle));
    if (!method.startsWith("Fetch.") && !ownedIO) {
      return undefined;
    }
    try {
      if (
        this.state.kind === "gone" ||
        this.state.kind === "retiring" ||
        this.closedOwners.has(owner)
      ) {
        throw new Error("Fetch session detached");
      }
      if (ownedIO && typeof handle === "string") {
        const stream = this.streams.get(handle);
        if (!stream || stream.owner !== owner || stream.closing) {
          throw new Error("Invalid Fetch stream handle for this session");
        }
        if (method === "IO.close") {
          return this.closeStream(handle, stream);
        }
        if (!stream.readable) {
          throw new Error("Fetch stream is no longer readable");
        }
        if (stream.reading) {
          throw new Error("Fetch stream already has a read in flight");
        }
        stream.reading = true;
        return this.send(method, { ...input, handle: stream.nativeHandle })
          .then((result) => {
            if (this.streams.get(handle) !== stream || this.closedOwners.has(owner)) {
              throw new Error("Fetch stream retired during read");
            }
            return result;
          })
          .catch((error: unknown) => {
            // A relay error may follow a native read that already advanced the cursor.
            stream.readable = false;
            throw error;
          })
          .finally(() => {
            stream.reading = false;
          });
      }
      if (method === "Fetch.enable") {
        if (this.state.kind === "idle") {
          this.state = {
            kind: "owned",
            lease: {
              owner,
              emit,
              prefix: `openclaw-fetch:${this.instanceId}:${++this.nextLease}:`,
              pauses: new Map(),
              operations: new Set(),
              control: Promise.resolve(),
              acceptEvents: true,
            },
          };
        }
        const lease = this.ownedLease(owner);
        const operation = lease.control.then(async () => {
          this.assertLiveLease(lease);
          if (this.state.kind !== "owned") {
            throw new Error("Fetch enable superseded by release");
          }
          if (this.responseCaptureInstalled && this.hasResponsePatterns(input)) throw new Error("Response interception is already owned by download capture");
          const result = await this.configure(async () => {
            const result = await this.nativeFetch(lease, "Fetch.enable", this.downloadParams(input, true));
            this.normalParams = input ?? {};
            return result;
          });
          this.assertLiveLease(lease);
          if (this.state.kind !== "owned" || this.closedOwners.has(owner)) {
            throw new Error("Fetch enable superseded by release");
          }
          return result;
        });
        this.trackOperation(lease, operation);
        lease.control = operation.then(
          () => undefined,
          () => undefined,
        );
        return operation;
      }
      if (method === "Fetch.disable") {
        if (!("lease" in this.state) || this.state.lease.owner !== owner) {
          return Promise.resolve({});
        }
        return this.release(this.state.lease, "disable").then(() => ({}));
      }
      if (this.responseCaptureInstalled && method === "Fetch.continueRequest" && input?.interceptResponse === true) throw new Error("Response interception is already owned by download capture");
      const stages = REQUEST_STAGES.get(method);
      if (!stages) {
        throw new Error(`Unsupported Fetch command: ${method}`);
      }
      const lease = this.ownedLease(owner);
      const requestId = input?.requestId;
      const nativeId =
        typeof requestId === "string" && requestId.startsWith(lease.prefix)
          ? requestId.slice(lease.prefix.length)
          : undefined;
      const pause = nativeId === undefined ? undefined : lease.pauses.get(nativeId);
      if (!pause) {
        throw new Error("Invalid Fetch requestId for this session");
      }
      if (pause.pending) {
        throw new Error("Fetch request already has a command in flight");
      }
      if (
        !stages.includes(pause.kind) ||
        (pause.kind === "stream" &&
          method === "Fetch.fulfillRequest" &&
          typeof input?.body !== "string")
      ) {
        throw new Error(`Invalid Fetch request stage for ${method}`);
      }
      const operation: Promise<unknown> = Promise.resolve().then(async () => {
        this.assertLiveLease(lease);
        if (lease.pauses.get(pause.nativeId) !== pause) {
          throw new Error("Fetch pause retired before command dispatch");
        }
        let result = await this.nativeFetch(lease, method, { ...input, requestId: pause.nativeId });
        this.assertLiveLease(lease);
        if (method === "Fetch.takeResponseBodyAsStream") {
          const response = asOptionalRecord(result);
          if (typeof response?.stream !== "string") {
            const error = new Error("Fetch stream response did not contain a stream handle");
            this.fence(lease, error);
            throw error;
          }
          const streamHandle = `${STREAM_PREFIX}${this.instanceId}:${++this.nextStream}`;
          this.streams.set(streamHandle, {
            owner: lease.owner,
            nativeHandle: response.stream,
            readable: true,
            reading: false,
          });
          result = { ...response, stream: streamHandle };
        }
        if (lease.pauses.get(pause.nativeId) === pause) {
          if (method === "Fetch.getResponseBody") {
            pause.kind = "buffered";
          } else if (method === "Fetch.takeResponseBodyAsStream") {
            pause.kind = "stream";
          } else {
            lease.pauses.delete(pause.nativeId);
          }
        }
        // Only native success proves body acquisition is quiescent. A rejected
        // relay promise leaves this pause pending until physical retirement.
        pause.pending = undefined;
        if (this.closedOwners.has(lease.owner) || this.state.kind === "retiring") {
          throw new Error("Fetch session closed during command");
        }
        return result;
      });
      pause.pending = operation;
      this.trackOperation(lease, operation);
      return operation;
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  event(method: string, params: unknown): boolean {
    if (method !== "Fetch.requestPaused" && method !== "Fetch.authRequired") {
      return false;
    }
    const input = asOptionalRecord(params);
    const state = this.state;
    const lease = "lease" in state ? state.lease : undefined;
    const response = method === "Fetch.requestPaused" && (input?.responseStatusCode !== undefined || input?.responseErrorReason !== undefined);
    if (response && this.responseCaptureInstalled && typeof input?.requestId === "string") {
      if (this.download?.refs.size && this.isDownloadResponse(input)) this.captureDownload(this.download, input);
      else void this.send("Fetch.continueResponse", { requestId: input.requestId }).catch(() => {});
      return true;
    }
    if (!lease?.acceptEvents || typeof input?.requestId !== "string") {
      return true;
    }
    const kind =
      method === "Fetch.authRequired"
        ? "auth"
        : input.responseStatusCode !== undefined || input.responseErrorReason !== undefined
          ? "response"
          : "request";
    const nativeId = input.requestId;
    lease.pauses.set(nativeId, { nativeId, kind });
    if (this.state.kind === "owned" && !this.closedOwners.has(lease.owner)) {
      const redirectedRequestId =
        typeof input.redirectedRequestId === "string"
          ? lease.prefix + input.redirectedRequestId
          : undefined;
      lease.emit(method, {
        ...input,
        requestId: lease.prefix + nativeId,
        ...(redirectedRequestId === undefined ? {} : { redirectedRequestId }),
      });
    }
    return true;
  }

  async close(owner: object): Promise<void> {
    this.closedOwners.add(owner);
    const state = this.state;
    if (state.kind === "uncertain" && state.lease.owner === owner) {
      throw state.error;
    }
    const lease = "lease" in state ? state.lease : undefined;
    if (lease?.owner === owner) {
      await this.release(lease, "close");
    }
    const results = await Promise.allSettled(
      [...this.streams]
        .filter(([, stream]) => stream.owner === owner)
        .map(([handle, stream]) => this.closeStream(handle, stream)),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, "Fetch stream cleanup failed");
    }
  }

  /**
   * Stop admission and run bounded best-effort cleanup before the physical owner detaches.
   * Existing hung commands are skipped; transport loss cannot guarantee fail-closed cancellation.
   */
  prepareRetirement(timeoutMs: number): Promise<{ errors: unknown[] }> {
    if (this.retirement) {
      return this.retirement;
    }
    const lease = "lease" in this.state ? this.state.lease : undefined;
    if (lease) {
      this.closedOwners.add(lease.owner);
      lease.acceptEvents = false;
    }
    const pauses = lease ? [...lease.pauses.values()].filter((pause) => !pause.pending) : [];
    lease?.pauses.clear();
    const streams = [...this.streams];
    this.download = undefined;
    const downloadPauses = [...this.downloadPauses.values()];
    this.state = { kind: "retiring", ...(lease ? { lease } : {}) };
    this.retirement = Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      const cleanup = [
        ...downloadPauses.map((pause) => this.cleanupDownload(pause)),
        ...pauses.map((pause) => this.sendPauseCleanup(pause)),
        ...streams.map(([handle, stream]) => this.closeStream(handle, stream)),
      ];
      const settled = Promise.all(
        cleanup.map(async (operation) => {
          try {
            await operation;
          } catch (error) {
            errors.push(error);
          }
        }),
      );
      const timedOut = await raceWithTimeout(
        settled.then(() => false),
        timeoutMs,
        () => true,
        { ref: false },
      );
      return {
        errors: [
          ...errors,
          ...(timedOut
            ? [new Error(`Fetch retirement cleanup timed out after ${timeoutMs}ms`)]
            : []),
        ],
      };
    });
    return this.retirement;
  }

  /** Physical loss cannot be canceled through a successor transport. */
  dispose(): void {
    const state = this.state;
    const lease = "lease" in state ? state.lease : undefined;
    if (lease) {
      lease.acceptEvents = false;
      lease.pauses.clear();
    }
    this.download = undefined;
    for (const pause of this.downloadPauses.values()) pause.canceled = true;
    this.downloadPauses.clear();
    this.streams.clear();
    this.state = { kind: "gone" };
  }

  /** An operation-scoped response claim shares this physical Fetch owner with routing. */
  async armDownloadCapture(owner: object, observer: RelayDownloadObserver, onError?: (error: Error) => void): Promise<() => Promise<void>> {
    if (["gone", "retiring", "releasing", "uncertain"].includes(this.state.kind)) throw new Error("Fetch attachment is unavailable for download capture");
    if (this.hasResponsePatterns(this.normalParams)) throw new Error("Download capture cannot take a response already owned by a response interceptor");
    if (this.download && this.download.owner !== owner) throw new Error("Download capture is owned by another client");
    const claim = this.download ?? { owner, observer, refs: new Map<object, ((error: Error) => void) | undefined>() };
    const ref = {};
    claim.refs.set(ref, onError); this.download = claim;
    try {
      await this.configure(async () => {
        if (this.download !== claim || !claim.refs.has(ref)) throw new Error("Download capture retired before admission");
        this.responseCaptureInstalled = true;
        await this.send("Fetch.enable", this.downloadParams(this.normalParams, this.state.kind === "owned"));
      });
    } catch (error) {
      claim.refs.delete(ref);
      if (!claim.refs.size && this.download === claim) this.download = undefined;
      throw error;
    }
    let released: Promise<void> | undefined;
    return () => released ??= (async () => {
      claim.refs.delete(ref);
      if (claim.refs.size || this.download !== claim) return;
      this.download = undefined;
      await Promise.allSettled([...this.downloadPauses.values()].filter((pause) => pause.claim === claim).map((pause) => this.cleanupDownload(pause)));
      if (this.state.kind === "gone" || this.state.kind === "retiring") return;
      await this.configure(async () => {
        if (this.state.kind === "owned") await this.send("Fetch.enable", this.normalParams ?? {});
        else if (!this.download) await this.send("Fetch.disable");
        if (!this.download) this.responseCaptureInstalled = false;
      });
    })();
  }

  notifyDownloadFailure(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    for (const notify of this.download?.refs.values() ?? []) {
      try { notify?.(failure); } catch { /* A consumer cannot prevent physical retirement. */ }
    }
  }

  downloadUnavailable(params: unknown): boolean {
    const input = asOptionalRecord(params);
    const claim = this.download;
    if (!claim || !claim.refs.size || typeof input?.url !== "string" || /^https?:\/\//u.test(input.url)) return false;
    const failure = new Error("Extension download byte capture supports HTTP(S) attachment responses; blob, data and file downloads are unavailable");
    this.notifyDownloadFailure(failure);
    return true;
  }

  private configure<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.configuration.then(operation);
    this.configuration = result.then(() => {}, () => {});
    return result;
  }

  private hasResponsePatterns(params: Record<string, unknown> | undefined): boolean {
    return Array.isArray(params?.patterns) && params.patterns.some((pattern) => asOptionalRecord(pattern)?.requestStage === "Response");
  }

  private downloadParams(params: Record<string, unknown> | undefined, normal: boolean): Record<string, unknown> {
    if (!this.download) return params ?? {};
    const patterns = normal ? (Array.isArray(params?.patterns) ? params.patterns : [{}]) : [];
    return { ...params, patterns: [...patterns, { urlPattern: "*", requestStage: "Response" }] };
  }

  private isDownloadResponse(params: Record<string, unknown>): params is DownloadResponseEvent {
    const request = asOptionalRecord(params.request);
    if (typeof params.requestId !== "string" || typeof request?.url !== "string" || !/^https?:\/\//u.test(request.url) || typeof params.frameId !== "string" ||
        typeof params.responseStatusCode !== "number" || params.responseStatusCode < 200 || params.responseStatusCode >= 300) return false;
    return Array.isArray(params.responseHeaders) && params.responseHeaders.some((header) => {
      const value = asOptionalRecord(header);
      return typeof value?.name === "string" && value.name.toLowerCase() === "content-disposition" &&
        typeof value.value === "string" && /^\s*attachment(?:;|$)/iu.test(value.value);
    });
  }

  private captureDownload(claim: DownloadClaim, input: DownloadResponseEvent): void {
    const nativeId = input.requestId;
    const pause: DownloadPause = { nativeId, claim, canceled: false };
    this.downloadPauses.set(nativeId, pause);
    const assertCurrent = () => {
      if (pause.canceled || this.download !== claim || !claim.refs.size || this.downloadPauses.get(nativeId) !== pause ||
          this.state.kind === "gone" || this.state.kind === "retiring" || this.state.kind === "uncertain") throw new Error("Download response ownership retired");
    };
    const open = () => pause.opening ??= (async (): Promise<[string, OwnedStream]> => {
      assertCurrent();
      const result = asOptionalRecord(await this.send("Fetch.takeResponseBodyAsStream", { requestId: nativeId }));
      if (typeof result?.stream !== "string") throw new Error("Download response has no readable native stream");
      const alias = `${STREAM_PREFIX}${this.instanceId}:download:${++this.nextStream}`;
      const stream: OwnedStream = { owner: claim.owner, nativeHandle: result.stream, readable: true, reading: false };
      this.streams.set(alias, stream); pause.stream = [alias, stream];
      try { assertCurrent(); } catch (error) { await this.closeStream(alias, stream).catch(() => {}); throw error; }
      return [alias, stream];
    })();
    const headers = input.responseHeaders.map(asOptionalRecord);
    const disposition = headers.find((header) => typeof header?.name === "string" && header.name.toLowerCase() === "content-disposition")?.value;
    const url = input.request.url;
    let suggestedFilename = new URL(url).pathname.split("/").at(-1) || "download.bin";
    if (typeof disposition === "string") {
      const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(disposition)?.[1];
      const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/iu.exec(disposition);
      if (encoded) { try { suggestedFilename = decodeURIComponent(encoded); } catch {} }
      else if (plain) suggestedFilename = (plain[1] ?? plain[2] ?? "download.bin").trim();
    }
    const response: RelayDownloadResponse = {
      frameId: input.frameId, url, suggestedFilename,
      read: async (size) => {
        const [alias] = await open(); assertCurrent();
        const operation = this.command(claim.owner, () => {}, "IO.read", { handle: alias, size });
        if (!operation) throw new Error("Download stream is unavailable");
        const result = asOptionalRecord(await operation); assertCurrent();
        if (typeof result?.data !== "string" || typeof result.eof !== "boolean" ||
            (result.base64Encoded !== undefined && typeof result.base64Encoded !== "boolean")) throw new Error("Invalid native download stream result");
        return { data: result.data, eof: result.eof, ...(result.base64Encoded === undefined ? {} : { base64Encoded: result.base64Encoded }) };
      },
      finish: () => this.cleanupDownload(pause),
      cancel: () => this.cleanupDownload(pause),
    };
    void claim.observer(response).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.notifyDownloadFailure(failure);
    }).finally(() => this.cleanupDownload(pause).catch(() => {}));
  }

  private cleanupDownload(pause: DownloadPause): Promise<void> {
    pause.canceled = true;
    return pause.cleaning ??= (async () => {
      const results = await Promise.allSettled([
        this.send("Fetch.failRequest", { requestId: pause.nativeId, errorReason: "Aborted" }),
        ...(pause.stream ? [this.closeStream(...pause.stream)] : []),
      ]);
      this.downloadPauses.delete(pause.nativeId);
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Download response cleanup failed");
    })();
  }

  private ownedLease(owner: object): Lease {
    if (this.state.kind === "uncertain") {
      throw this.state.error;
    }
    if (this.state.kind !== "owned" || this.state.lease.owner !== owner) {
      throw new Error("Fetch interception is owned by another session or is being released");
    }
    return this.state.lease;
  }

  private assertLiveLease(lease: Lease): void {
    if (!("lease" in this.state) || this.state.lease !== lease || this.state.kind === "retiring") {
      throw new Error("Fetch attachment or lease retired");
    }
    if (this.state.kind === "uncertain") {
      throw this.state.error;
    }
  }

  private fence(lease: Lease, error: unknown): void {
    if ("lease" in this.state && this.state.lease === lease && this.state.kind !== "retiring") {
      lease.acceptEvents = false;
      this.state = { kind: "uncertain", lease, error };
    }
  }

  private async nativeFetch(
    lease: Lease,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    this.assertLiveLease(lease);
    try {
      const result = await this.send(method, params);
      this.assertLiveLease(lease);
      return result;
    } catch (error) {
      // A protocol error can follow a partial native mutation or post-command access check.
      this.fence(lease, error);
      throw error;
    }
  }

  private trackOperation(lease: Lease, operation: Promise<unknown>): void {
    lease.operations.add(operation);
    void operation
      .finally(() => {
        lease.operations.delete(operation);
      })
      .catch(() => {});
  }

  private release(lease: Lease, reason: "disable" | "close"): Promise<void> {
    this.assertLiveLease(lease);
    if (this.state.kind === "releasing") {
      if (reason === "close") {
        this.state.reason = "close";
      }
      return this.state.done;
    }
    const done = Promise.resolve().then(async () => {
      await lease.control;
      await Promise.allSettled(lease.operations);
      this.assertLiveLease(lease);
      const closeRequested = this.state.kind === "releasing" && this.state.reason === "close";
      if (!closeRequested && [...lease.pauses.values()].some((pause) => pause.kind === "stream")) {
        this.state = { kind: "owned", lease };
        throw new Error(
          "Fetch.disable requires streamed responses to be failed or fulfilled first",
        );
      }
      lease.acceptEvents = false;
      if (closeRequested) {
        const pauses = [...lease.pauses.values()];
        const streams = [...this.streams].filter(([, stream]) => stream.owner === lease.owner);
        lease.pauses.clear();
        // Events racing this bounded snapshot are consumed and dropped. Native disable may resume them.
        const settled = await Promise.allSettled([
          ...pauses.map((pause) => this.sendPauseCleanup(pause)),
          ...streams.map(([handle, stream]) => this.closeStream(handle, stream)),
        ]);
        const errors = settled.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length > 0) {
          const error = new AggregateError(errors, "Fetch owner cleanup failed");
          this.fence(lease, error);
          throw error;
        }
      }
      await this.configure(async () => {
        if (this.download) await this.nativeFetch(lease, "Fetch.enable", this.downloadParams(undefined, false));
        else await this.nativeFetch(lease, "Fetch.disable");
        this.normalParams = undefined;
      });
      lease.pauses.clear();
      this.state = { kind: "idle" };
    });
    this.state = { kind: "releasing", lease, reason, done };
    return done;
  }

  private sendPauseCleanup(pause: Pause): Promise<unknown> {
    return pause.kind === "auth"
      ? this.send("Fetch.continueWithAuth", {
          requestId: pause.nativeId,
          authChallengeResponse: { response: "CancelAuth" },
        })
      : this.send("Fetch.failRequest", { requestId: pause.nativeId, errorReason: "Aborted" });
  }

  private closeStream(handle: string, stream: OwnedStream): Promise<unknown> {
    // Native IO.close removes the handle from its IO context. Only confirmed
    // success releases the raw-handle claim; uncertain closes stay fenced until detach.
    stream.readable = false;
    return (stream.closing ??= this.send("IO.close", { handle: stream.nativeHandle }).then(
      (result) => {
        this.streams.delete(handle);
        return result;
      },
    ));
  }
}
