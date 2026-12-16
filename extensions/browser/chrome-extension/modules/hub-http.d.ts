export function createHubHttp(options: {
  origin: string; isCurrent(): boolean; fetchImpl?: typeof fetch; headers?: Record<string, string>;
}): (path: string, body: unknown) => Promise<Record<string, unknown>>;
/** Thrown for a non-2xx Hub answer; status is the HTTP status. */
export type HubHttpError = Error & { status?: number };
