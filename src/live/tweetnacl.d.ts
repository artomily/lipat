declare module "tweetnacl" {
  interface KeyPair {
    publicKey: Uint8Array;
    secretKey: Uint8Array;
  }
  interface KeyPairFn {
    (): KeyPair;
    fromSeed(seed: Uint8Array): KeyPair;
  }
  interface DetachedFn {
    (msg: Uint8Array, secretKey: Uint8Array): Uint8Array;
    verify(msg: Uint8Array, sig: Uint8Array, publicKey: Uint8Array): boolean;
  }
  interface Sign {
    keyPair: KeyPairFn;
    detached: DetachedFn;
  }
  const nacl: { sign: Sign };
  export default nacl;
}
