import { connectHubAgent } from "./agent-client.js";

if (process.argv.includes("--help")) {
  console.log("Developer title-read smoke check: set HUB_ORIGIN, HUB_BROWSER_ID, HUB_FINGERPRINT and HUB_AGENT. Connect an approved browser with an ordinary page. Policy hub-native-development-3 supports the prepared original-engine runtime; this smoke check only reads a title. Use dev-browser or createHubBrowserRuntime for original actions. No action retries.");
} else {
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  let resolveInventory: () => void;
  const inventory = new Promise<void>((resolve) => { resolveInventory = resolve; });
  const session = await connectHubAgent({ hubOrigin: required("HUB_ORIGIN"), browserId: required("HUB_BROWSER_ID"),
    fingerprint: required("HUB_FINGERPRINT"), agent: required("HUB_AGENT"),
    onEvent: (frame) => { if (frame.type === "hello") resolveInventory(); } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([inventory, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("No shared-page inventory received")), 10_000);
    })]);
    clearTimeout(timer);
    const tab = session.tabs[0];
    if (!tab) throw new Error("Share one ordinary test page from the extension popup first");
    await session.command({ type: "attach", tabId: tab.tabId });
    await session.command({ type: "cdp", tabId: tab.tabId, method: "Page.enable", params: {} });
    await session.command({ type: "cdp", tabId: tab.tabId, method: "Runtime.enable", params: {} });
    const result = await session.command({ type: "cdp", tabId: tab.tabId, method: "Runtime.evaluate",
      params: { expression: "document.title", returnByValue: true } }) as { result?: { value?: unknown } };
    console.log(JSON.stringify({ status: "native title read", title: result.result?.value }));
  } finally {
    clearTimeout(timer);
    session.close();
  }
}
