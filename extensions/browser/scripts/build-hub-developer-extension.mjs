// node extensions/browser/scripts/build-hub-developer-extension.mjs [OUT]
//   [--hub-origin URL]... [--relay-origin URL]...
// Each --hub-origin names the same Hub (first = primary, the one enrollment uses);
// --relay-origin likewise for its relay. The folder always gets hub-origins.json (the
// alias list the worker may fail over along; empty without flags, so copying a build over
// an older folder replaces its list) and, with origins, host_permissions for exactly those hosts.
import { copyFile, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalHubOrigin } from "../chrome-extension/modules/hub-installation-proof.js";
import { HUB_ORIGINS_FILE, parseHubOrigins } from "../chrome-extension/modules/hub-origin-failover.js";
import { writeHubPackageIndex } from "./hub-package-index.mjs";

const source = fileURLToPath(new URL("../chrome-extension/", import.meta.url));
const license = fileURLToPath(new URL("../../../LICENSE", import.meta.url));
const hubOrigins = [];
const relayOrigins = [];
let target;
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--hub-origin" || arg === "--relay-origin") {
    const value = process.argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    const origin = canonicalHubOrigin(value);
    const list = arg === "--hub-origin" ? hubOrigins : relayOrigins;
    if (list.includes(origin)) throw new Error(`Duplicate ${arg} ${origin}`);
    list.push(origin);
  } else if (!arg.startsWith("--") && target === undefined) target = arg;
  else throw new Error(`Usage: [OUT] [--hub-origin URL]... [--relay-origin URL]... (bad argument ${JSON.stringify(arg)})`);
}
if (relayOrigins.length && !hubOrigins.length) throw new Error("--relay-origin needs at least one --hub-origin");
const origins = { hubOrigins, relayOrigins };
if (!parseHubOrigins(JSON.stringify(origins))) throw new Error("Invalid origin list (at most 3 hub and 3 relay origins, canonical, no wildcard hosts)");
const output = target ? path.resolve(target) : await mkdtemp(path.join(tmpdir(), "agent-hub-browser-dev-"));
if (target) await mkdir(output); // Refuse to overwrite any existing bundle or live installation.
const manifest = JSON.parse(await readFile(path.join(source, "hub-manifest.json"), "utf8"));
await mkdir(path.join(output, "modules"));
await copyFile(path.join(source, "hub-manifest.json"), path.join(output, "manifest.json"));
await copyFile(license, path.join(output, "LICENSE"));
for (const name of ["hub-background.js", "hub-settings.html", "hub-settings.js", "hub-settings.css"]) {
  await copyFile(path.join(source, name), path.join(output, name));
}
let bytes = (await stat(path.join(output, "manifest.json"))).size + (await stat(path.join(output, "LICENSE"))).size;
for (const name of ["hub-background.js", "hub-settings.html", "hub-settings.js", "hub-settings.css"]) bytes += (await stat(path.join(output, name))).size;
for (const item of await readdir(path.join(source, "modules"), { withFileTypes: true })) {
  if (!item.isFile() || !item.name.endsWith(".js") || /\.test\./u.test(item.name)) continue;
  await copyFile(path.join(source, "modules", item.name), path.join(output, "modules", item.name));
  bytes += (await stat(path.join(output, "modules", item.name))).size;
}
for (const name of [manifest.background.service_worker, manifest.options_ui.page]) await stat(path.join(output, name));
const hostPattern = (origin) => { const url = new URL(origin); return `${url.protocol}//${url.hostname}/*`; };
if (hubOrigins.length) {
  // Granted at install, so connecting (and failing over) needs no permission prompt.
  // optional_host_permissions stays for manual pairing with another Hub.
  manifest.host_permissions = [...new Set([...hubOrigins, ...relayOrigins].map(hostPattern))];
  bytes -= (await stat(path.join(output, "manifest.json"))).size;
  await writeFile(path.join(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  bytes += (await stat(path.join(output, "manifest.json"))).size;
}
await writeFile(path.join(output, HUB_ORIGINS_FILE), `${JSON.stringify(origins, null, 2)}\n`);
bytes += (await stat(path.join(output, HUB_ORIGINS_FILE))).size;
// Written last: the self-update reloads only into a folder that matches it.
const indexed = await writeHubPackageIndex(output);
console.log(JSON.stringify({ output, name: manifest.name, version: manifest.version, bytes, indexed,
  hubOrigins, relayOrigins, ...(hubOrigins.length ? { hostPermissions: manifest.host_permissions } : {}), status: "development; not installed" }));
