import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { canonicalHubOrigin, createHubInstallationIdentity, createHubInstallationProof } from "./hub-installation-proof.js";

const browserId = "00000000-0000-4000-8000-000000000001";
const nonce = Buffer.alloc(32, 7).toString("base64url");
const origin = "https://hub.example";
const now = () => 1_000;

test("installation proof verifies independently and is bound to audience, origin and browser", async () => {
  const identity = await createHubInstallationIdentity(webcrypto);
  await assert.rejects(webcrypto.subtle.exportKey("pkcs8", identity.privateKey));
  const publicKey = await webcrypto.subtle.importKey("spki", Buffer.from(identity.publicKeySpki, "base64url"),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sign = createHubInstallationProof({ kind: "relay", origin, browserId, ...identity, now, cryptoApi: webcrypto });
  const signature = Buffer.from(await sign({ v: 1, type: "challenge", nonce, expiresAt: 31_000 }), "base64url");
  assert.equal(signature.length, 64);
  const verify = (text) => webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey,
    signature, new TextEncoder().encode(text));
  assert.equal(await verify(`agent-hub.relay.v1\nhttps://hub.example\n${browserId}\n${nonce}`), true);
  assert.equal(await verify(`agent-hub.device.v1\nhttps://hub.example\n${browserId}\n${nonce}`), false);
  assert.equal(await verify(`agent-hub.relay.v1\nhttps://other.example\n${browserId}\n${nonce}`), false);
  assert.equal(await verify(`agent-hub.relay.v1\nhttps://hub.example\n00000000-0000-4000-8000-000000000002\n${nonce}`), false);
  await assert.rejects(sign({ v: 1, type: "challenge", nonce, expiresAt: 31_000 }), /consumed/u);
});

test("invalid challenges cannot produce a proof", async () => {
  const identity = await createHubInstallationIdentity(webcrypto);
  for (const challenge of [
    { nonce, expiresAt: 1_000 },
    { nonce, expiresAt: 36_001 },
    { nonce: nonce.slice(1), expiresAt: 31_000 },
    { nonce, expiresAt: 31_000, extra: true },
  ]) {
    const sign = createHubInstallationProof({ kind: "device", origin, browserId, ...identity, now, cryptoApi: webcrypto });
    await assert.rejects(sign(challenge));
  }
});

test("origin validation rejects credentials, insecure remote hosts and hidden URL data", () => {
  assert.equal(canonicalHubOrigin("https://HUB.example:443/"), origin);
  assert.equal(canonicalHubOrigin("http://127.0.0.1:1234"), "http://127.0.0.1:1234");
  for (const value of ["http://hub.example", "https://user:secret@hub.example", "https://hub.example/path",
    "https://hub.example/?ticket=x", "https://hub.example/#ticket=x", "wss://hub.example"]) {
    assert.throws(() => canonicalHubOrigin(value));
  }
});

test("challenge proof tolerates a bounded server clock lead", async () => {
  const identity = await createHubInstallationIdentity(webcrypto);
  for (const kind of ["device", "relay"]) {
    const sign = createHubInstallationProof({ kind, origin, browserId, ...identity, now, cryptoApi: webcrypto });
    const challenge = { nonce, expiresAt: 36_000, ...(kind === "relay" ? {v: 1, type: "challenge"} : {}) };
    assert.equal(Buffer.from(await sign(challenge), "base64url").length, 64);
  }
});
