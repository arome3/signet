import { canonicalJson } from "./canonical.js";
import { b64u, fromB64u, jwkToHex, okpJwk, verifyJws } from "./sdjwt.js";
import { edPrivateKey } from "./credential.js";
import { sign as edSign } from "node:crypto";

/**
 * x402 offer-and-receipt extension (specs/extensions/extension-offer-and-receipt.md, v0.6), JWS format,
 * EdDSA: the 402 carries signed offers and the settlement response a signed receipt, so the price cannot
 * change between offer and payment and the buyer holds a portable proof of payment.
 *
 * Signer authorization is a MUST in the spec. Signet uses its DNS route: TXT `_controllers.<domain>` =
 * `v=1;controller=did:jwk:<base64url JWK>`, and the JWS `kid` names that did:jwk. Payloads are canonical
 * JSON (sorted keys; the same as JCS for these flat payloads).
 */
export const OFFER_RECEIPT = "offer-receipt";

export interface OfferPayload {
  version: 1;
  resourceUrl: string;
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amount: string;
  validUntil?: number;
}

export interface ReceiptPayload {
  version: 1;
  network: string;
  resourceUrl: string;
  payer: string;
  issuedAt: number;
  transaction?: string;
}

export interface SignedArtifact {
  format: "jws";
  signature: string;
  acceptIndex?: number;
}

export const didJwk = (pubHex: string) => `did:jwk:${b64u(JSON.stringify(okpJwk(pubHex)))}`;
export const controllerTxt = (pubHex: string) => `v=1;controller=${didJwk(pubHex)}`;

function jws(payload: object, seedHex: string, pubHex: string): string {
  const input = `${b64u(JSON.stringify({ alg: "EdDSA", kid: `${didJwk(pubHex)}#0` }))}.${b64u(canonicalJson(payload))}`;
  return `${input}.${b64u(edSign(null, Buffer.from(input, "ascii"), edPrivateKey(seedHex)))}`;
}

export const signOffer = (p: OfferPayload, seedHex: string, pubHex: string): SignedArtifact => ({ format: "jws", acceptIndex: 0, signature: jws(p, seedHex, pubHex) });
export const signReceiptArtifact = (p: ReceiptPayload, seedHex: string, pubHex: string): SignedArtifact => ({ format: "jws", signature: jws(p, seedHex, pubHex) });

/**
 * Verifies a signed artifact: the kid is a did:jwk the domain's `_controllers` TXT authorises, the
 * signature verifies with that key, and the payload matches what is expected field by field.
 */
export function verifyArtifact<T extends object>(a: unknown, authorizedDids: string[], expected: Partial<T>): { issues: string[]; payload?: T } {
  const art = a as Partial<SignedArtifact> | undefined;
  if (!art || art.format !== "jws" || typeof art.signature !== "string") return { issues: ["signed_artifact_missing"] };
  try {
    const header = JSON.parse(fromB64u(art.signature.split(".")[0]).toString("utf8")) as { kid?: string };
    const did = String(header.kid ?? "").replace(/#.*$/, "");
    if (!authorizedDids.includes(did)) return { issues: ["signer_not_authorized_for_domain"] };
    const jwk = JSON.parse(fromB64u(did.slice("did:jwk:".length)).toString("utf8"));
    const { payload } = verifyJws(art.signature, jwkToHex(jwk));
    const issues = Object.entries(expected)
      .filter(([k, v]) => v !== undefined && (payload as Record<string, unknown>)[k] !== v)
      .map(([k]) => `signed_artifact_mismatch:${k}`);
    return { issues, payload: payload as T };
  } catch {
    return { issues: ["signed_artifact_invalid"] };
  }
}

/** did:jwk controllers named in TXT records of `_controllers.<domain>`. */
export function controllersFromTxt(records: string[]): string[] {
  return records.map((r) => /^v=1;controller=(did:jwk:[A-Za-z0-9_-]+)$/.exec(r.trim())?.[1]).filter((x): x is string => !!x);
}
