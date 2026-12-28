// Browser shim for the small subset of node:crypto used by src/core/crypto.ts.
// Ed25519 is standard TweetNaCl (pure JS, random keys from WebCrypto); SHA-256
// comes from @noble/hashes. Outputs use the same SPKI/PKCS8 PEM formats as Node.
import nacl from "tweetnacl";
import { sha256 } from "@noble/hashes/sha2.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type BinaryLike = string | Uint8Array | ArrayBuffer;

function toU8(value: BinaryLike): Uint8Array {
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  return new Uint8Array(value);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function hexEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function hexDecode(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function b64Encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64Decode(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64UrlEncode(bytes: Uint8Array): string {
  return b64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function b64UrlDecode(text: string): Uint8Array {
  let s = text.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return b64Decode(s);
}

export class MiniBuffer extends Uint8Array {
  toString(encoding = "utf8"): string {
    if (encoding === "hex") return hexEncode(this);
    if (encoding === "base64") return b64Encode(this);
    if (encoding === "base64url") return b64UrlEncode(this);
    return decoder.decode(this);
  }
}

function bufferFrom(value: BinaryLike, encoding = "utf8"): MiniBuffer {
  if (typeof value === "string") {
    if (encoding === "base64url") return new MiniBuffer(b64UrlDecode(value));
    if (encoding === "base64") return new MiniBuffer(b64Decode(value));
    if (encoding === "hex") return new MiniBuffer(hexDecode(value));
    return new MiniBuffer(encoder.encode(value));
  }
  if (value instanceof Uint8Array) return new MiniBuffer(value);
  return new MiniBuffer(new Uint8Array(value));
}
Object.defineProperty(MiniBuffer, "from", { value: bufferFrom, writable: true, configurable: true });

// src/core/crypto.ts calls Buffer.from(..., "utf8" | "base64url") and
// digest("hex"), so expose a minimal Buffer-compatible global for the bundle.
(globalThis as any).Buffer = MiniBuffer;
// network.ts falls back to process.env when options.env is omitted (attacks).
(globalThis as any).process = (globalThis as any).process ?? { env: {} };

const SPKI_PREFIX = hexDecode("302a300506032b6570032100");
const PKCS8_PREFIX = hexDecode("302e020100300506032b657004220420");

function pemEncode(label: string, der: Uint8Array): string {
  const b64 = b64Encode(der);
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function pemDecode(pem: string): Uint8Array {
  const b64 = pem.replace(/-----(BEGIN|END) [^-]+-----/g, "").replace(/\s+/g, "");
  return b64Decode(b64);
}

class MiniKey {
  type: "public" | "private";
  der: Uint8Array;

  constructor(type: "public" | "private", der: Uint8Array) {
    this.type = type;
    this.der = der;
  }

  export(options: { type?: string; format?: string } = {}): string | MiniBuffer {
    if (options.format === "pem") {
      return pemEncode(this.type === "public" ? "PUBLIC KEY" : "PRIVATE KEY", this.der);
    }
    return new MiniBuffer(this.der);
  }
}

function rawPublicFromDer(der: Uint8Array): Uint8Array {
  if (der.length < 32) throw new Error("Invalid Ed25519 public key");
  return der.slice(der.length - 32);
}

function seedFromPrivateDer(der: Uint8Array): Uint8Array {
  if (der.length < 32) throw new Error("Invalid Ed25519 private key");
  return der.slice(der.length - 32);
}

export function generateKeyPairSync(_type?: string): { publicKey: MiniKey; privateKey: MiniKey } {
  const pair = nacl.sign.keyPair();
  const seed = pair.secretKey.slice(0, 32);
  return {
    publicKey: new MiniKey("public", concat(SPKI_PREFIX, pair.publicKey)),
    privateKey: new MiniKey("private", concat(PKCS8_PREFIX, seed)),
  };
}

export function createPublicKey(pem: string | MiniKey): MiniKey {
  if (pem instanceof MiniKey) return pem;
  return new MiniKey("public", pemDecode(pem));
}

export function createPrivateKey(pem: string | MiniKey): MiniKey {
  if (pem instanceof MiniKey) return pem;
  return new MiniKey("private", pemDecode(pem));
}

export function sign(_algorithm: unknown, data: BinaryLike, key: MiniKey | string): MiniBuffer {
  const k = typeof key === "string" ? createPrivateKey(key) : key;
  const seed = seedFromPrivateDer(k.der);
  const secretKey = nacl.sign.keyPair.fromSeed(seed).secretKey;
  return new MiniBuffer(nacl.sign.detached(toU8(data), secretKey) as any);
}

export function verify(_algorithm: unknown, data: BinaryLike, key: MiniKey | string, signature: BinaryLike): boolean {
  try {
    const k = typeof key === "string" ? createPublicKey(key) : key;
    return nacl.sign.detached.verify(toU8(data), toU8(signature), rawPublicFromDer(k.der));
  } catch {
    return false;
  }
}

export function randomBytes(size: number): MiniBuffer {
  const out = new Uint8Array(size);
  globalThis.crypto.getRandomValues(out);
  return new MiniBuffer(out);
}

export function createHash(_algorithm = "sha256") {
  const parts: Uint8Array[] = [];
  return {
    update(data: BinaryLike) {
      parts.push(toU8(data));
      return this;
    },
    digest(encoding?: string): string | MiniBuffer {
      let total: Uint8Array = new Uint8Array(0);
      for (const part of parts) total = concat(total, part);
      const hash = sha256(total);
      if (encoding === "hex") return hexEncode(hash);
      return new MiniBuffer(hash);
    },
  };
}

export default {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
};
