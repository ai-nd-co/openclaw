import { createServer } from "node:http";
import { attachHubBrowserRelay } from "./relay-server.js";
import { isHubNativeCommand } from "../../../chrome-extension/modules/hub-method-policy.js";

if (process.argv.includes("--help")) {
  console.log("Development relay: set HUB_ORIGIN, HUB_RELAY_ORIGIN, HUB_RELAY_TOKEN; optional HUB_RELAY_PORT. Binds only127.0.0.1. Use fresh development credentials.");
} else {
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const port = Number(process.env.HUB_RELAY_PORT ?? "0");
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("Invalid development relay port");
  const server = createServer((_request, response) => {
    response.writeHead(404, { "Cache-Control": "no-store" }); response.end();
  });
  const relay = attachHubBrowserRelay(server, { hubOrigin: required("HUB_ORIGIN"),
    relayOrigin: required("HUB_RELAY_ORIGIN"), relayToken: required("HUB_RELAY_TOKEN"),
    validateNativeCommand: isHubNativeCommand });
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await relay.close();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    await relay.ready;
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    const address = server.address();
    console.log(JSON.stringify({ status: "development relay ready", host: "127.0.0.1", port: typeof address === "object" ? address?.port : null }));
    process.once("SIGINT", () => { void close(); });
    process.once("SIGTERM", () => { void close(); });
  } catch {
    await close();
    throw new Error("Development relay could not obtain live Hub authority");
  }
}
