// Standard Ed25519 (Node's built-in OpenSSL wrapper) and SHA-256.
// No custom cryptography lives in this project.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

export interface SignedEnvelope {
  from: string;
  type: string;
  body: unknown;
  nonce: string;
  iat: number;
  exp: number;
  sig: string;
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Deterministic JSON: object keys sorted, undefined omitted. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((x) => canonical(x)).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function canonicalHash(value: unknown): string {
  return sha256Hex(canonical(value));
}

/** An ID is derived from the public key: prefix + SHA-256 of SPKI DER. */
export function idFromPublicKey(publicKeyPem: string, prefix = "ag"): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return `${prefix}_${createHash("sha256").update(der).digest("hex").slice(0, 32)}`;
}

export const agentIdFromPublicKey = (publicKeyPem: string): string => idFromPublicKey(publicKeyPem, "ag");
export const ownerIdFromPublicKey = (publicKeyPem: string): string => idFromPublicKey(publicKeyPem, "own");

export function randomNonce(): string {
  return randomBytes(16).toString("base64url");
}

export function signText(privateKeyPem: string, text: string): string {
  return sign(null, Buffer.from(text, "utf8"), createPrivateKey(privateKeyPem)).toString("base64url");
}

export function verifyText(publicKeyPem: string, text: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(text, "utf8"), createPublicKey(publicKeyPem), Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** Sign a canonical JSON object. */
export function signObject(privateKeyPem: string, value: unknown): string {
  return signText(privateKeyPem, canonical(value));
}

export function verifyObject(publicKeyPem: string, value: unknown, signature: string): boolean {
  return verifyText(publicKeyPem, canonical(value), signature);
}

export function envelopePayload(e: Omit<SignedEnvelope, "sig">): string {
  return canonical({ from: e.from, type: e.type, body: e.body, nonce: e.nonce, iat: e.iat, exp: e.exp });
}

/**
 * Build and sign an envelope. `from` is normally the signer's own ID.
 * Attacks may pass a different `from`; the signature is still made with `privateKeyPem`.
 */
export function signEnvelope(
  privateKeyPem: string,
  fields: { from: string; type: string; body: unknown; now?: number; ttlMs?: number; nonce?: string },
): SignedEnvelope {
  const now = fields.now ?? Date.now();
  const unsigned = {
    from: fields.from,
    type: fields.type,
    body: fields.body,
    nonce: fields.nonce ?? randomNonce(),
    iat: now,
    exp: now + (fields.ttlMs ?? 2 * 60 * 1000),
  };
  return { ...unsigned, sig: signText(privateKeyPem, envelopePayload(unsigned)) };
}

/** Check the signature only, against one public key. Timing, nonce and identity are checked by the network. */
export function verifyEnvelopeSignature(e: SignedEnvelope, publicKeyPem: string): boolean {
  const { sig, ...unsigned } = e;
  return verifyText(publicKeyPem, envelopePayload(unsigned), sig);
}
