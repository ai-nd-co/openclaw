// Writes the package index the extension's self-update checks before it reloads
// (chrome-extension/modules/hub-self-update.js): the manifest version and the
// SHA-256 of every packaged file except agent-hub.json and the index itself.
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { HUB_PACKAGE_INDEX, parseHubPackageIndex } from "../chrome-extension/modules/hub-self-update.js";

async function listFiles(root, dir = "") {
  const files = [];
  for (const item of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = dir ? `${dir}/${item.name}` : item.name;
    if (item.isDirectory()) files.push(...await listFiles(root, relative));
    else if (item.isFile()) files.push(relative);
  }
  return files.sort();
}

/** Call after the folder's last content change (including any manifest rewrite). */
export async function writeHubPackageIndex(root, { mode } = {}) {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const files = {};
  for (const name of await listFiles(root)) {
    if (name === "agent-hub.json" || name === HUB_PACKAGE_INDEX) continue;
    files[name] = createHash("sha256").update(await readFile(path.join(root, name))).digest("hex");
  }
  const text = `${JSON.stringify({ version: manifest.version, files }, null, 2)}\n`;
  if (!parseHubPackageIndex(text)) throw new Error(`${HUB_PACKAGE_INDEX} would not validate`);
  await writeFile(path.join(root, HUB_PACKAGE_INDEX), text, mode === undefined ? {} : { mode });
  return Object.keys(files).length;
}
