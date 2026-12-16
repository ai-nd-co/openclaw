// Builds an Agent Hub Browser folder + zip that registers itself with a packaged
// enrollment key (agent-hub.json) and connects with no Options-page step.
//
//   node extensions/browser/scripts/build-enrolled-hub-extension.mjs \
//     --hub-origin https://hub.example [--hub-origin https://hub.alias.example]... \
//     --enrollment-key-file ./key.txt \
//     [--relay-origin https://relay.example]... [--label "Office Chrome"] --out ./agent-hub-browser
//
// Repeated --hub-origin/--relay-origin name the same Hub/relay under several names
// (first = primary, the one the key is redeemed at); the folder gets hub-origins.json
// and host_permissions for exactly those hosts (v0.5.4 alias failover).
// The key is read from a file that only its owner can read (0600); it is never
// accepted from argv or the environment and never printed. The folder and zip
// are written with owner-only modes because they carry the key.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { canonicalHubOrigin } from "../chrome-extension/modules/hub-installation-proof.js";
import { parsePackagedHubConfig } from "../chrome-extension/modules/hub-pairing.js";

const builder = fileURLToPath(new URL("./build-hub-developer-extension.mjs", import.meta.url));
const VERSION = "0.5.6";

function parseArgs(argv) {
  const known = new Set(["--hub-origin", "--enrollment-key-file", "--relay-origin", "--label", "--out"]);
  const repeatable = new Set(["--hub-origin", "--relay-origin"]);
  const values = { "hub-origin": [], "relay-origin": [] };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!known.has(flag) || value === undefined || value.startsWith("--") ||
        (!repeatable.has(flag) && values[flag.slice(2)] !== undefined)) {
      throw new Error(`Usage: --hub-origin URL... --enrollment-key-file FILE --out DIR [--relay-origin URL]... [--label NAME] (bad argument ${JSON.stringify(flag)})`);
    }
    if (repeatable.has(flag)) values[flag.slice(2)].push(value);
    else values[flag.slice(2)] = value;
  }
  for (const required of ["enrollment-key-file", "out"]) {
    if (!values[required]) throw new Error(`Missing --${required}`);
  }
  if (!values["hub-origin"].length) throw new Error("Missing --hub-origin");
  return values;
}

async function readKey(file) {
  const info = await lstat(file);
  if (!info.isFile()) throw new Error("The enrollment key file must be a regular file");
  if ((info.mode & 0o077) !== 0) throw new Error("The enrollment key file must not be readable by group or others (chmod 600)");
  const key = (await readFile(file, "utf8")).trim();
  if (!/^[A-Za-z0-9_-]{43}$/u.test(key)) throw new Error("The enrollment key file does not hold a 43-character base64url key");
  return key;
}

const hostPattern = (origin) => { const url = new URL(origin); return `${url.protocol}//${url.hostname}/*`; };

async function listFiles(root, dir = "") {
  const files = [];
  for (const item of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = dir ? `${dir}/${item.name}` : item.name;
    if (item.isDirectory()) files.push(...await listFiles(root, relative));
    else if (item.isFile()) files.push(relative);
  }
  return files.sort();
}

/** Minimal deflate zip (no external zip tool); entries sit at the archive root. */
async function writeZip(root, files, out, onCreate) {
  const locals = [];
  const central = [];
  let offset = 0;
  const dosTime = 0; const dosDate = (1 << 5) | 1; // 1980-01-01: reproducible archives.
  for (const name of files) {
    const data = await readFile(path.join(root, name));
    const packed = deflateRawSync(data, { level: 9 });
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE((3 << 8) | 20, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10); entry.writeUInt16LE(dosTime, 12);
    entry.writeUInt16LE(dosDate, 14); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(((0o100600) << 16) >>> 0, 38); entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  const archive = Buffer.concat([...locals, ...central, end]);
  const handle = await open(out, "wx", 0o600);
  onCreate();
  try { await handle.writeFile(archive); } finally { await handle.close(); }
  return archive;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const hubOrigins = args["hub-origin"].map((origin) => canonicalHubOrigin(origin));
  const relayOrigins = args["relay-origin"].map((origin) => canonicalHubOrigin(origin));
  const hubOrigin = hubOrigins[0];
  const label = args.label ?? "Chrome";
  const key = await readKey(path.resolve(args["enrollment-key-file"]));
  const config = JSON.stringify({ hubOrigin, enrollmentKey: key, label });
  // Same validation the extension applies, so a folder that builds also enrolls.
  if (!parsePackagedHubConfig(config)) throw new Error("Invalid --label (1-80 characters, no control characters)");
  const out = path.resolve(args.out);
  const zipPath = `${out}.zip`;
  for (const target of [out, zipPath]) {
    if (await stat(target).then(() => true, () => false)) throw new Error(`Refusing to overwrite ${target}`);
  }
  await mkdir(path.dirname(out), { recursive: true });
  let zipCreated = false;
  try {
    // The developer builder writes host_permissions, hub-origins.json and, last, the index
    // the self-update checks (agent-hub.json is never listed).
    await promisify(execFile)(process.execPath, [builder, out,
      ...hubOrigins.flatMap((origin) => ["--hub-origin", origin]),
      ...relayOrigins.flatMap((origin) => ["--relay-origin", origin])]);
    const manifest = JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8"));
    if (manifest.version !== VERSION) throw new Error(`hub-manifest.json is ${manifest.version}, expected ${VERSION}`);
    // Granted at install, so the unattended enrollment needs no permission prompt.
    const expected = [...new Set([...hubOrigins, ...relayOrigins].map(hostPattern))];
    if (JSON.stringify(manifest.host_permissions) !== JSON.stringify(expected)) throw new Error("host_permissions do not match the origins");
    await writeFile(path.join(out, "agent-hub.json"), `${config}\n`, { mode: 0o600, flag: "wx" });
    const files = await listFiles(out);
    for (const name of files) await chmod(path.join(out, name), 0o600);
    for (const dir of new Set(files.map((name) => path.dirname(name)).filter((dir) => dir !== "."))) {
      await chmod(path.join(out, dir), 0o700);
    }
    await chmod(out, 0o700);
    const archive = await writeZip(out, files, zipPath, () => { zipCreated = true; });
    let bytes = 0;
    for (const name of files) bytes += (await stat(path.join(out, name))).size;
    console.log(JSON.stringify({ folder: out, folderBytes: bytes, files: files.length, zip: zipPath,
      zipBytes: archive.length, zipSha256: createHash("sha256").update(archive).digest("hex"),
      version: VERSION, hubOrigins, relayOrigins, hostPermissions: manifest.host_permissions }));
  } catch (error) {
    // A half-built folder or zip may already hold the key; do not leave either behind.
    await rm(out, { recursive: true, force: true });
    if (zipCreated) await rm(zipPath, { force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Build failed");
  process.exitCode = 1;
});
