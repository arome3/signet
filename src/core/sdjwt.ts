import { createHash, randomBytes, sign as edSign, verify as edVerify } from "node:crypto";
import { edPrivateKey, edPublicKey } from "./credential.js";

/**
 * The small part of SD-JWT (RFC 9901 / IETF SD-JWT) and Delegate SD-JWT that AP2 v0.2 mandates use,
 * with EdDSA (Ed25519) only: compact JWS, salted disclosures, array-element digests `{"...": d}`, and a
 * key-bound SD-JWT whose `sd_hash` chains it to the token before it. Base64url JSON and SHA-256: no
 * dependency. Inputs to every parse are capped; anything unexpected throws (callers fail closed).
 */
export const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
export const fromB64u = (s: string) => Buffer.from(s, "base64url");
export const sha256b64u = (s: string) => b64u(createHash("sha256").update(s, "ascii").digest());

const MAX_TOKEN = 64 * 1024;

export interface Disclosure {
  /** The encoded disclosure as it appears between tildes. */
  encoded: string;
  digest: string;
  value: unknown;
}

/** Array-element disclosure: [salt, value]. */
export function discloseElement(value: unknown): Disclosure {
  const encoded = b64u(JSON.stringify([b64u(randomBytes(16)), value]));
  return { encoded, digest: sha256b64u(encoded), value };
}

export function decodeDisclosure(encoded: string): Disclosure {
  if (encoded.length > MAX_TOKEN || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("bad disclosure encoding");
  const arr = JSON.parse(fromB64u(encoded).toString("utf8"));
  if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== "string") throw new Error("not an array-element disclosure");
  return { encoded, digest: sha256b64u(encoded), value: arr[1] };
}

export function signJws(header: Record<string, unknown>, payload: Record<string, unknown>, seedHex: string): string {
  const input = `${b64u(JSON.stringify({ ...header, alg: "EdDSA" }))}.${b64u(JSON.stringify(payload))}`;
  return `${input}.${b64u(edSign(null, Buffer.from(input, "ascii"), edPrivateKey(seedHex)))}`;
}

export function verifyJws(jws: string, pubHex: string): { header: Record<string, unknown>; payload: Record<string, any> } {
  const parts = jws.split(".");
  if (parts.length !== 3 || jws.length > MAX_TOKEN) throw new Error("not a compact JWS");
  const header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
  if (header.alg !== "EdDSA") throw new Error("only EdDSA is accepted");
  if (!edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"), edPublicKey(pubHex), fromB64u(parts[2]))) throw new Error("bad signature");
  return { header, payload: JSON.parse(fromB64u(parts[1]).toString("utf8")) };
}

/** Ed25519 public key (hex) as an OKP JWK, and back. */
export const okpJwk = (pubHex: string) => ({ kty: "OKP", crv: "Ed25519", x: b64u(Buffer.from(pubHex, "hex")) });
export function jwkToHex(jwk: unknown): string {
  const j = jwk as { kty?: string; crv?: string; x?: string };
  if (j?.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.x !== "string") throw new Error("cnf key must be an Ed25519 OKP JWK");
  const raw = fromB64u(j.x);
  if (raw.length !== 32) throw new Error("bad Ed25519 key length");
  return raw.toString("hex");
}

/** Compact SD-JWT: `<jws>~<d1>~...~<dn>~` (no key binding). */
export function compact(jws: string, disclosures: Disclosure[]): string {
  return [jws, ...disclosures.map((d) => d.encoded)].join("~") + "~";
}

export function splitCompact(token: string): { jws: string; disclosures: Disclosure[] } {
  if (token.length > MAX_TOKEN || !token.endsWith("~")) throw new Error("not a compact SD-JWT");
  const parts = token.slice(0, -1).split("~");
  if (parts.length > 64) throw new Error("too many disclosures");
  return { jws: parts[0], disclosures: parts.slice(1).map(decodeDisclosure) };
}

/** Replaces `{"...": digest}` array elements with their disclosed values; undisclosed ones are dropped. */
export function revealArray(arr: unknown, byDigest: Map<string, Disclosure>): unknown[] {
  if (!Array.isArray(arr)) throw new Error("expected an array");
  const out: unknown[] = [];
  for (const el of arr) {
    const d = el && typeof el === "object" && !Array.isArray(el) && Object.keys(el).length === 1 ? (el as Record<string, unknown>)["..."] : undefined;
    if (typeof d === "string") {
      const found = byDigest.get(d);
      if (found) out.push(found.value);
    } else out.push(el);
  }
  return out;
}
