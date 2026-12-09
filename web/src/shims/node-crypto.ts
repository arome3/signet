// Browser stand-in for the parts of node:crypto that Signet's verification code uses (SHA-256, random bytes).
import { sha256 } from "@concordium/web-sdk";
import { Buffer } from "buffer";

export function createHash(alg: string) {
  if (alg !== "sha256") throw new Error(`unsupported hash ${alg}`);
  const parts: Uint8Array[] = [];
  const h = {
    update(d: string | Uint8Array) {
      parts.push(typeof d === "string" ? Buffer.from(d, "utf8") : d);
      return h;
    },
    digest(enc?: "hex" | "base64") {
      const out = Buffer.from(sha256(parts));
      return enc ? out.toString(enc) : out;
    },
  };
  return h;
}

export function randomBytes(n: number) {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(n)));
}

// Signing and synchronous Ed25519 are Node-only. Core modules that import them still load in the browser;
// calling one throws, and every check that catches the throw fails (fail closed). Browser code verifies
// Ed25519 with WebCrypto instead (web/src/verify.ts).
const nodeOnly = (name: string) => () => {
  throw new Error(`${name} is not available in the browser`);
};
export const verify = nodeOnly("crypto.verify");
export const sign = nodeOnly("crypto.sign");
export const createPublicKey = nodeOnly("crypto.createPublicKey");
export const createPrivateKey = nodeOnly("crypto.createPrivateKey");
export const generateKeyPairSync = nodeOnly("crypto.generateKeyPairSync");
export const createHmac = nodeOnly("crypto.createHmac");
