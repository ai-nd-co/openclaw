import type { BrowserProfileConfig } from "openclaw/plugin-sdk/config-contracts";

export type ManagedBrowserHeadlessSource = "request" | "env" | "profile" | "config" | "default";

export type ResolvedBrowserProfile = {
  name: string;
  /** Omitted only by legacy callers; defaults to Chromium. */
  engine?: NonNullable<BrowserProfileConfig["engine"]>;
  cdpPort: number;
  cdpUrl: string;
  cdpHost: string;
  cdpIsLoopback: boolean;
  userDataDir?: string;
  mcpCommand?: string;
  mcpArgs?: string[];
  color: string;
  driver: "openclaw" | "existing-session" | "extension" | "hub";
  hub?: { connection: string; origin: string; browserId: string; agent: string; fingerprintEnv: string };
  executablePath?: string;
  headless: boolean;
  headlessSource?: "profile" | "config" | "default";
  attachOnly: boolean;
};
