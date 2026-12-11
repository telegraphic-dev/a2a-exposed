// Crypto agility: a post-quantum suite must arrive as a new extension version, never be
// accepted as v1. Each case is validly re-signed, so only the suite/version check can refuse it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyPublicBundle, verifyMessage, canonical, SEALED_SUITE, SEALED_URI } from "../src/sealed-keys.ts";
import { generateIdentity, seal, verifyBundle, verifyEnvelopeSignature, SUITE } from "../../encryption/index.mjs";

const b64 = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64url");
const resign = async (key: CryptoKey, domain: string, value: any) => {
 const { signature, ...body } = value;
 return { ...body, signature: b64(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(domain + canonical(body)))) };
};
const variants = [{ suite: "HPKE-XWing-SHA256-ChaCha20Poly1305" }, { suite: "HPKE-MLKEM768-SHA256-ChaCha20Poly1305" }, { v: 2 }];

test("server and local client accept the same single v1 suite", () => {
 assert.equal(SEALED_SUITE, SUITE);
});

test("a validly signed bundle naming another suite or version is refused, not downgraded", async () => {
 const alice = await generateIdentity("https://alice.example.com/.well-known/agent-card.json");
 assert.equal((await verifyPublicBundle(alice.bundle)).suite, SEALED_SUITE);
 for (const change of variants) {
  const bundle = await resign(alice.signingKey, "a2a-exposed sealed key v1\n", { ...alice.bundle, ...change });
  await assert.rejects(verifyPublicBundle(bundle), /invalid sealed public bundle/, JSON.stringify(change));
  await assert.rejects(verifyBundle(bundle, { cardUrl: bundle.cardUrl, identityKey: bundle.identityKey }), JSON.stringify(change));
 }
});

test("a validly signed envelope naming another suite or version is refused by server and client", async () => {
 const alice = await generateIdentity("https://alice.example.com/.well-known/agent-card.json");
 const bob = await generateIdentity("https://bob.example.com/.well-known/agent-card.json");
 const binding = { contextId: "ctx-1", messageId: "msg-1", taskId: null, role: "user", kind: "message", state: null };
 const envelope = await seal({ identity: alice, recipient: bob.bundle, binding, content: { parts: [{ text: "fixture" }] } });
 const message = (data: any) => ({ kind: "message", role: "user", messageId: "msg-1", contextId: "ctx-1", extensions: [SEALED_URI], parts: [{ kind: "data", data, metadata: { [SEALED_URI]: { v: 1 } } }] });
 assert.equal((await verifyMessage(message(envelope), alice.bundle, bob.bundle)).suite, SEALED_SUITE);
 for (const change of variants) {
  const changed = await resign(alice.signingKey, "a2a-exposed sealed envelope v1\n", { ...envelope, ...change });
  await assert.rejects(verifyMessage(message(changed), alice.bundle, bob.bundle), /invalid sealed message/, JSON.stringify(change));
  await assert.rejects(verifyEnvelopeSignature({ envelope: changed, sender: alice.bundle, recipient: bob.bundle }), { code: "extension_unsupported" });
 }
});
