import { createHubInstallationIdentity, canonicalHubOrigin } from "./hub-installation-proof.js";

// chrome.storage JSON serialization cannot preserve a nonextractable CryptoKey.
// IndexedDB uses structured clone and belongs to this extension origin only.
export function createHubInstallationStore({ indexedDB = globalThis.indexedDB,
  cryptoApi = globalThis.crypto } = {}) {
  let opening;
  const open = () => {
    if (opening) return opening;
    const attempt = new Promise((resolve, reject) => {
    let abandoned = false;
    const request = indexedDB.open("openclaw-agent-hub-browser-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("installation");
    request.onerror = () => reject(new Error("Cannot open Hub installation storage"));
    request.onblocked = () => {
      abandoned = true;
      reject(new Error("Close older Hub settings before updating installation storage"));
    };
    request.onsuccess = () => {
      if (abandoned) { request.result.close(); return; }
      request.result.onversionchange = () => { request.result.close(); if (opening === attempt) opening = undefined; };
      resolve(request.result);
    };
    });
    opening = attempt;
    void attempt.catch(() => { if (opening === attempt) opening = undefined; });
    return attempt;
  };
  const transaction = async (mode, update) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("installation", mode);
      const store = tx.objectStore("installation");
      let result;
      let failure;
      const request = store.get("identity");
      request.onsuccess = () => {
        try {
          result = update(request.result ?? null);
          if (mode === "readwrite") store.put(result, "identity");
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(failure ?? new Error("Hub installation storage failed"));
    });
  };
  return {
    async close() {
      const pending = opening;
      if (pending) (await pending.catch(() => null))?.close();
      if (opening === pending) opening = undefined;
    },
    read: () => transaction("readonly", (record) => record),
    remove: () => transaction("readwrite", () => null),
    async loadOrCreate() {
      const existing = await transaction("readonly", (record) => record);
      if (existing) return existing;
      // Never await WebCrypto inside an IndexedDB transaction: it can auto-commit.
      const identity = await createHubInstallationIdentity(cryptoApi);
      return transaction("readwrite", (record) => record ?? { ...identity,
        browserId: null, hubOrigin: null, stopped: true });
    },
    saveRegistration({ browserId, hubOrigin, stopped }) {
      const origin = canonicalHubOrigin(hubOrigin);
      if (typeof browserId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(browserId)) {
        throw new Error("Invalid Hub registration identifier");
      }
      return transaction("readwrite", (record) => {
        if (!record) throw new Error("Hub installation key is missing");
        if (record.browserId && (record.browserId !== browserId || record.hubOrigin !== origin)) {
          throw new Error("Disconnect the existing Hub registration before replacing it");
        }
        // Enrollment saves the approved registration and its unstopped state together.
        return { ...record, browserId, hubOrigin: origin, ...(typeof stopped === "boolean" ? { stopped } : {}) };
      });
    },
    // The only path that changes a paired origin (v0.5.4 alias failover): the same
    // browserId and key, from the origin read before the attempt to a packaged alias
    // whose Hub accepted the installation proof. The old origin is retired for good.
    async migrateHubOrigin({ browserId, from, to, aliases }) {
      const source = canonicalHubOrigin(from);
      const target = canonicalHubOrigin(to);
      if (source === target || !Array.isArray(aliases) || !aliases.includes(source) || !aliases.includes(target)) {
        throw new Error("Hub origin migration is limited to packaged aliases");
      }
      return transaction("readwrite", (record) => {
        if (!record?.browserId || record.browserId !== browserId || record.hubOrigin !== source) {
          throw new Error("Hub registration changed during origin migration");
        }
        // Append-only: a pairing never moves back to a name it left.
        const retired = Array.isArray(record.retiredHubOrigins) ? record.retiredHubOrigins : [];
        if (retired.includes(target)) throw new Error("Hub origin was retired for this pairing");
        return { ...record, hubOrigin: target, retiredHubOrigins: [...new Set([...retired, source])] };
      });
    },
    setStopped(stopped) {
      if (typeof stopped !== "boolean") throw new Error("Invalid Hub Stop state");
      return transaction("readwrite", (record) => {
        if (!record) throw new Error("Hub installation key is missing");
        return { ...record, stopped };
      });
    },
  };
}
