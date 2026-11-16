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
