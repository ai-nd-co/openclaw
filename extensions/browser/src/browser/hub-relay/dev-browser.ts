import { createHubBrowserRuntime } from "./browser-runtime.js";
import { pwAi } from "../pw-ai.js";

type ActionName = keyof typeof pwAi;
const actionName = (value: string): value is ActionName => Object.hasOwn(pwAi, value);
const [action = "--help", json = "{}"] = process.argv.slice(2);
if (action === "--help") {
  console.log(`Hub browser developer client: <tabs|original action name> [JSON options]
Set HUB_ORIGIN, HUB_BROWSER_ID, HUB_FINGERPRINT and HUB_AGENT.
Each invocation owns one session. Use createHubBrowserRuntime for persistent
snapshot/ref workflows; call runtime.actions with runtime.options(originalOptions)
and close the runtime in finally. Unsupported native capabilities report failure.
Actions: ${Object.keys(pwAi).join(", ")}`);
} else {
  if (action !== "tabs" && !actionName(action)) throw new Error("Unknown original browser action; use --help");
  const options: unknown = JSON.parse(json);
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Options must be a JSON object");
  for (const key of ["cdpUrl", "ssrfPolicy", "browserFilesystemLocal", "uploadPathsFallbackOnPayloadLimit"]) {
    if (Object.hasOwn(options, key)) throw new Error(`The authenticated runtime supplies ${key}`);
  }
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const runtime = await createHubBrowserRuntime({ hubOrigin: required("HUB_ORIGIN"), browserId: required("HUB_BROWSER_ID"),
    fingerprint: required("HUB_FINGERPRINT"), agent: required("HUB_AGENT") });
  try {
    // Only the existing cache query takes a positional URL. Every other exported
    // engine operation receives its original options object, without reinterpretation.
    const result: unknown = action === "tabs" ? runtime.tabs() : await Reflect.apply(runtime.actions[action], runtime.actions,
      [action === "hasCachedPlaywrightBrowserConnection" ? runtime.cdpUrl : runtime.options(options)]);
    console.log(JSON.stringify(result ?? null));
  } finally {
    await runtime.close();
  }
}
