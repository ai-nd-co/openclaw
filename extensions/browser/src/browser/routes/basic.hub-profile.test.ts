import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ create: vi.fn() }));
// Profile creation does not inspect an existing-session Chrome MCP browser.
vi.mock("../chrome-mcp.js", () => ({ getChromeMcpPid: vi.fn(), takeChromeMcpSnapshot: vi.fn() }));
vi.mock("../server-context.js", () => ({ withProfileContextOperation: vi.fn() }));
vi.mock("../profiles-service.js", () => ({ createBrowserProfilesService: () => ({ createProfile: mocks.create }) }));
import { registerBrowserBasicRoutes } from "./basic.js";
import { createBrowserRouteApp, createBrowserRouteResponse } from "./test-helpers.js";
import type { BrowserRouteContext } from "../server-context.js";

beforeEach(() => { vi.resetAllMocks(); mocks.create.mockResolvedValue({ ok: true, profile: "remote" }); });
async function request(body: Record<string, unknown>) {
  const app = createBrowserRouteApp();
  // Creation is service-owned; this route does not access profile/browser state.
  registerBrowserBasicRoutes(app.app, {} as BrowserRouteContext);
  const response = createBrowserRouteResponse();
  await app.postHandlers.get("/profiles/create")!({ params: {}, query: {}, body }, response.res);
  return response;
}
it("projects only the named owner connection and approved browser actor", async () => {
  const response = await request({ name: "remote", driver: "hub", hubConnection: "office", hubBrowserId: "synthetic-id", hubAgent: "worker" });
  expect(response.statusCode).toBe(200);
  expect(mocks.create).toHaveBeenCalledWith({ name: "remote", driver: "hub", hub: { connection: "office", browserId: "synthetic-id", agent: "worker" },
    color: undefined, cdpUrl: undefined, userDataDir: undefined });
});
it.each(["hubOrigin", "hubFingerprintEnv", "hubConnections", "origin", "fingerprintEnv", "hub"])("rejects caller-supplied %s before creating a profile", async (key) => {
  const response = await request({ name: "remote", driver: "hub", hubConnection: "office", hubBrowserId: "synthetic-id", hubAgent: "worker", [key]: "attacker-selected" });
  expect(response.statusCode).toBe(400);
  expect(mocks.create).not.toHaveBeenCalled();
});
