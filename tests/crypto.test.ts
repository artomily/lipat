import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentIdFromPublicKey,
  canonical,
  generateKeyPair,
  idFromPublicKey,
  ownerIdFromPublicKey,
  signEnvelope,
  signObject,
  verifyEnvelopeSignature,
  verifyObject,
} from "../src/core/crypto.ts";

test("agent IDs are derived from Ed25519 public keys", () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const idA = agentIdFromPublicKey(a.publicKey);
  assert.equal(idA, idFromPublicKey(a.publicKey, "ag"));
  assert.notEqual(idA, agentIdFromPublicKey(b.publicKey));
  assert.match(idA, /^ag_[0-9a-f]{32}$/);
  assert.match(ownerIdFromPublicKey(a.publicKey), /^own_[0-9a-f]{32}$/);
});

test("canonical JSON ignores object key order", () => {
  assert.equal(canonical({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), canonical({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }));
});

test("Ed25519 envelope signature covers from, type, body, nonce, iat and exp", () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const env = signEnvelope(a.privateKey, { from: "ag_victim", type: "work.submit", body: { x: 1 }, now: 1_000_000, ttlMs: 60_000 });
  assert.equal(verifyEnvelopeSignature(env, a.publicKey), true);
  assert.equal(verifyEnvelopeSignature(env, b.publicKey), false);
  for (const tampered of [
    { ...env, body: { x: 2 } },
    { ...env, from: "ag_other" },
    { ...env, type: "review.submit" },
    { ...env, exp: env.exp + 1 },
    { ...env, nonce: env.nonce + "x" },
  ]) {
    assert.equal(verifyEnvelopeSignature(tampered, a.publicKey), false);
  }
});

test("object signatures for evidence detect changes", () => {
  const a = generateKeyPair();
  const doc = { taskId: "tsk_1", participants: [{ agentId: "ag_x", role: "solver" }] };
  const sig = signObject(a.privateKey, doc);
  assert.equal(verifyObject(a.publicKey, doc, sig), true);
  assert.equal(verifyObject(a.publicKey, { ...doc, taskId: "tsk_2" }, sig), false);
});
