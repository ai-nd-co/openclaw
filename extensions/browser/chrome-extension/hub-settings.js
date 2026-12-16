import { canonicalHubOrigin } from "./modules/hub-installation-proof.js";

const element = (id) => document.getElementById(id);
const message = (text) => { element("message").textContent = text; };
async function call(type, values = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...values });
  if (!result?.ok) throw new Error(result?.error ?? "The browser background did not respond");
  return result;
}
// Read straight from storage, so it shows even when the background's queue is stuck.
async function showUpdate() {
  const running = chrome.runtime.getManifest().version;
  const last = (await chrome.storage.local.get("hubSelfUpdateLast"))?.hubSelfUpdateLast;
  const when = Number.isFinite(last?.at) ? new Date(last.at).toLocaleTimeString() : "";
  element("update").textContent = !last || last.outcome === "current" ?
    `Version ${running}${when ? `; folder checked at ${when}` : ""}.` :
    `Version ${running}. Update${last.target ? ` to ${last.target}` : ""} not applied at ${when} (${last.outcome}): ${last.reason ?? "no reason recorded"}.`;
}
let statusPending = false;
let updatePending = false;
async function refresh() {
  if (!updatePending) {
    updatePending = true;
    void showUpdate().catch(() => {}).finally(() => { updatePending = false; });
  }
  // hub.status runs in the background's serial queue: one request at a time, and say so when it does not answer.
  if (statusPending) return;
  statusPending = true;
  const unanswered = setTimeout(() => {
    element("state").textContent = "The background has not answered for 10 s; an earlier task may be stuck. " +
      "Reloading the extension now would resume tabs you paused.";
  }, 10_000);
  let result;
  try { result = await call("hub.status"); } finally { clearTimeout(unanswered); statusPending = false; }
  element("state").textContent = `${result.state}: ${result.hint}`;
  element("actor").textContent = result.actor ? `Controlled by ${result.actor}` : "No agent is controlling this browser.";
  element("fingerprint").textContent = result.fingerprint ? `Installation fingerprint: ${result.fingerprint}` : "";
  if (result.hubOrigin && !element("origin").value) element("origin").value = result.hubOrigin;
  element("pair").disabled = Boolean(result.browserId);
  element("enroll").hidden = !result.packaged || Boolean(result.browserId);
}
async function action(type) {
  message("");
  try {
    await call(type);
    // Stop answers only after it is saved; say so even if the status refresh is slow.
    if (type === "hub.stop") message("Remote control stopped and saved.");
    await refresh();
  } catch (error) { message(error.message); }
}
element("export-public-key").addEventListener("click", async () => {
  try {
    const result = await call("hub.exportPublicKey");
    const url = URL.createObjectURL(new Blob([result.publicKeySpki], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url; link.download = "agent-hub-browser-public-key.txt";
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 30_000);
    message("Public key saved. Your private key was not exported.");
  } catch (error) { message(error.message); }
});
element("pairing").addEventListener("submit", async (event) => {
  event.preventDefault(); message("");
  let code = element("code").value;
  try {
    const origin = canonicalHubOrigin(element("origin").value.trim());
    const url = new URL(origin);
    // Permission is requested in the user gesture and only for the chosen Hub host.
    const granted = await chrome.permissions.request({ origins: [`${url.protocol}//${url.hostname}/*`] });
    if (!granted) throw new Error("Allow access to this Hub host to register the browser");
    await call("hub.pair", { hubOrigin: origin, label: element("label").value, code });
    await refresh();
  } catch (error) { message(error.message); }
  finally { code = ""; element("code").value = ""; }
});
for (const [id, type] of [["stop", "hub.stop"], ["connect", "hub.connect"], ["remove", "hub.remove"], ["enroll", "hub.enroll"]]) {
  element(id).addEventListener("click", () => { void action(type); });
}
void refresh().catch((error) => message(error.message));
const poll = setInterval(() => { void refresh().catch(() => {}); }, 2000);
addEventListener("pagehide", () => clearInterval(poll), { once: true });
