import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
const gateway = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/gateway-runtime", () => ({ callGatewayFromCli: gateway }));
import { defaultRuntime } from "openclaw/plugin-sdk/runtime-env";
import { registerBrowserManageCommands } from "./browser-cli-manage.js";

afterEach(() => { vi.restoreAllMocks(); gateway.mockReset(); });
function program() {
  const root = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  const browser = root.command("browser");
  registerBrowserManageCommands(browser, () => ({}));
  return root;
}
it("parses original create-profile Hub flags and sends only the owner connection reference", async () => {
  gateway.mockResolvedValue({ ok: true, profile: "work", transport: "extension", cdpPort: null, cdpUrl: "hub+cdp://pending", color: "blue", isRemote: true });
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  await program().parseAsync(["browser", "create-profile", "--name", "work", "--driver", "hub", "--hub-connection", "office",
    "--hub-browser-id", "12345678-1234-4234-8234-123456789abc", "--hub-agent", "worker"], { from: "user" });
  expect(gateway.mock.calls[0][0]).toBe("browser.request");
  expect(gateway.mock.calls[0][2]).toMatchObject({ method: "POST", path: "/profiles/create", body: {
    name: "work", driver: "hub", hubConnection: "office", hubBrowserId: "12345678-1234-4234-8234-123456789abc", hubAgent: "worker",
  } });
  expect(gateway.mock.calls[0][2].body).not.toHaveProperty("hubOrigin");
  expect(gateway.mock.calls[0][2].body).not.toHaveProperty("hubFingerprintEnv");
});
it("does not accept an arbitrary Hub origin as a create-profile flag", async () => {
  await expect(program().parseAsync(["browser", "create-profile", "--name", "work", "--driver", "hub", "--hub-origin", "https://attacker.example"], { from: "user" })).rejects.toThrow("unknown option");
  expect(gateway).not.toHaveBeenCalled();
});
