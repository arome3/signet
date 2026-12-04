import { canonicalJson } from "./canonical.js";
import { convertPublicKey, ethAddress, getPublicKey, personalSign, verifyPersonal } from "./secp256k1.js";
import type { BadgeVerdict } from "./types.js";

/**
 * External agents: an AI agent that already runs on Ethereum, Base or another EVM chain, identified by
 * its secp256k1 key, made accountable on Concordium through CIS-8 (External Key Registry).
 *
 * CIS-8 binds an external public key to a Concordium account. The account sends `registerExternalKey`
 * with a proof made by the external key: a personal_sign (EIP-191) over the CIS-8 canonical message,
 * which names that account, the CIS-8 contract and the Concordium genesis hash (no cross-network replay).
 * `ownerOfKey` then answers "which Concordium account controls this key", from chain.
 *
 * In Signet the OWNER registers the agent's key (the agent's key signs the proof, the owner's account
 * sends the transaction), so the binding says: this EVM agent answers to this verified Concordium person.
 * The owner-signed mandate names the key (`mandate.external`); a merchant reads the binding from chain on
 * every payment and requires the agent to sign the order with that key. Revoking the binding (CIS-8
 * `revoke`, owner only) stops the agent at every merchant, like the CIS-4 credential Stop.
 *
 * Two shapes:
 *   - external only: the agent has no CIS-8004 badge; its Signet id is CAIP-10 (`eip155:84532:0xAbc...`),
 *     and its CIS-8 registration's metadata carries `signet.mandate` (mandate hash) and `signet.payer`
 *     (the Concordium account that pays, which only the owner can set).
 *   - badge plus key: a CIS-8004 badge as usual, and the mandate also names the EVM key, so each order
 *     needs both the badge proof and the EVM signature.
 *
 * Order signatures: personal_sign (EIP-191) over Signet's canonical JSON of the order context. Chosen over
 * a raw secp256k1 signature on the hash because it is the scheme CIS-8 itself uses for EVM keys (one key,
 * one signer call), every EVM wallet and agent framework exposes it (signMessage), the "\x19Ethereum
 * Signed Message" prefix keeps it from ever being a valid Ethereum transaction signature, and the signed
 * text is readable JSON naming the merchant and the order (raw-hash signing, eth_sign, is refused by
 * wallets for good reason).
 */

/** CIS-8 ExternalKeyId as Signet uses it (EVM keys only). */
export interface ExternalKey {
  /** CAIP-2 chain id, e.g. "eip155:84532" (Base Sepolia), "eip155:8453" (Base), "eip155:1". */
  namespace: string;
  /** All EVM registrations on testnet so far use the 33-byte compressed form. */
  keyType: "secp256k1-compressed" | "secp256k1-uncompressed";
  /** SEC1 public key, lowercase hex (66 or 130 characters). */
  publicKey: string;
}

/** What the mandate names: the key and the CIS-8 contract ("index,subindex") the owner bound it in. */
export interface ExternalRef extends ExternalKey {
  registry: string;
}

export interface Cis8Registration {
  owner: string;
  key: ExternalKey | { namespace: string; keyType: string; publicKey: string };
  proofScheme: string;
  metadata: Record<string, string>;
  status: "Active" | "Revoked";
  /** ms since epoch */
  lastUpdated: number;
}

/** Read-only view of one CIS-8 contract. Throws when the chain cannot be read (callers fail closed). */
export interface ExternalKeyReader {
  /** The contract, "index,subindex". */
  readonly registry: string;
  readonly network: string;
  /** The active registration of `key`, or undefined when there is none (never registered, or revoked). */
  ownerOfKey(key: ExternalKey): Promise<Cis8Registration | undefined>;
}

export const PERSONAL_SIGN = "ethereum-personal-sign";
/** CIS-8 metadata keys Signet reads (written by the owner, the only account the contract lets write them). */
export const META_MANDATE = "signet.mandate";
export const META_PAYER = "signet.payer";

const EVM_NS = /^eip155:\d{1,20}$/;
const CAIP10 = /^(eip155:\d{1,20}):(0x[0-9a-fA-F]{40})$/;

export function isExternalAgentId(id: string | undefined): boolean {
  return typeof id === "string" && CAIP10.test(id);
}

/** Issues with the shape of a key (namespace, type, length, point on the curve). */
export function externalKeyIssues(k: unknown): string[] {
  const key = k as Partial<ExternalKey> | undefined;
  if (!key || typeof key.namespace !== "string" || typeof key.publicKey !== "string") return ["external_key_malformed"];
  if (!EVM_NS.test(key.namespace)) return ["external_namespace_not_evm"];
  const len = key.keyType === "secp256k1-compressed" ? 66 : key.keyType === "secp256k1-uncompressed" ? 130 : 0;
  if (!len || key.publicKey.length !== len || !/^[0-9a-f]+$/.test(key.publicKey)) return ["external_key_malformed"];
  try {
    convertPublicKey(Buffer.from(key.publicKey, "hex"), true);
  } catch {
    return ["external_key_malformed"];
  }
  return [];
}

export function sameKey(a: ExternalKey | undefined, b: ExternalKey | undefined): boolean {
  return !!a && !!b && a.namespace === b.namespace && a.keyType === b.keyType && a.publicKey.toLowerCase() === b.publicKey.toLowerCase();
}

export const keyOf = (r: ExternalKey): ExternalKey => ({ namespace: r.namespace, keyType: r.keyType, publicKey: r.publicKey });

/** The agent's EVM address (EIP-55). */
export function externalAddress(key: ExternalKey): string {
  return ethAddress(Buffer.from(key.publicKey, "hex"));
}

/** CAIP-10 account id, the agent's Signet id when it has no badge: "eip155:84532:0xAbC...". */
export function externalAgentId(key: ExternalKey): string {
  return `${key.namespace}:${externalAddress(key)}`;
}

/** The public key (hex) of an EVM private key, in the encoding `keyType` names. */
export function externalPublicKey(privateKeyHex: string, keyType: ExternalKey["keyType"] = "secp256k1-compressed"): string {
  return Buffer.from(getPublicKey(Buffer.from(privateKeyHex.replace(/^0x/, ""), "hex"), keyType === "secp256k1-compressed")).toString("hex");
}

// ---- Per-order signature -------------------------------------------------------------------------

/** What the agent signs for each order: the merchant's challenge, bound to this agent. */
export interface ExternalContext {
  agent: string;
  audience: string;
  orderHash: string;
  session: string;
  nonce: string;
}

export interface ExternalProof {
  key: ExternalKey;
  /** 0x + 65 bytes r || s || v (personal_sign). */
  signature: string;
}

const DOMAIN = "signet-external-agent/v1";

/** The text the agent's EVM key signs with personal_sign (readable in any wallet). */
export function externalMessage(ctx: ExternalContext): string {
  return canonicalJson({ domain: DOMAIN, agent: ctx.agent, audience: ctx.audience, orderHash: ctx.orderHash, session: ctx.session, nonce: ctx.nonce });
}

export function signExternal(privateKeyHex: string, key: ExternalKey, ctx: ExternalContext): ExternalProof {
  if (externalPublicKey(privateKeyHex, key.keyType) !== key.publicKey.toLowerCase()) throw new Error("private key does not match the external key");
  const sig = personalSign(externalMessage(ctx), Buffer.from(privateKeyHex.replace(/^0x/, ""), "hex"));
  return { key: keyOf(key), signature: "0x" + Buffer.from(sig).toString("hex") };
}

/** Issues with an order signature against the key the mandate names (fail closed on anything malformed). */
export function checkExternalProof(proof: unknown, expected: ExternalKey, ctx: ExternalContext): string[] {
  const p = proof as Partial<ExternalProof> | undefined;
  if (!p || typeof p.signature !== "string" || !p.key) return ["external_proof_missing"];
  if (!sameKey(p.key, expected)) return ["external_key_mismatch"];
  if (!/^0x[0-9a-fA-F]{130}$/.test(p.signature)) return ["external_signature_invalid"];
  return verifyPersonal(externalMessage(ctx), Buffer.from(p.signature.slice(2), "hex"), Buffer.from(expected.publicKey, "hex")) ? [] : ["external_signature_invalid"];
}

// ---- Binding (CIS-8, from chain) ------------------------------------------------------------------

/**
 * The mandate's key must be bound, now, to the mandate's owner in the CIS-8 contract this verifier
 * trusts. Read from chain on every call: a revoked or re-registered key is refused at once.
 */
export async function checkExternalBinding(ref: ExternalRef | undefined, owner: string, reader: ExternalKeyReader | undefined): Promise<{ issues: string[]; registration?: Cis8Registration }> {
  if (!ref) return { issues: ["mandate_names_no_external_key"] };
  const shape = externalKeyIssues(ref);
  if (shape.length) return { issues: shape };
  if (!reader) return { issues: ["external_key_unverifiable"] };
  if (ref.registry !== reader.registry) return { issues: ["external_registry_untrusted"] };
  let reg: Cis8Registration | undefined;
  try {
    reg = await reader.ownerOfKey(keyOf(ref));
  } catch {
    return { issues: ["external_key_unverifiable"] };
  }
  if (!reg) return { issues: ["external_key_not_bound"] };
  const issues: string[] = [];
  if (reg.status !== "Active") issues.push("external_key_revoked");
  if (reg.owner !== owner) issues.push("external_key_not_bound_to_owner");
  if (reg.proofScheme !== PERSONAL_SIGN) issues.push("external_key_unexpected_proof_scheme");
  return { issues, registration: reg };
}

/**
 * Everything a merchant checks about an external key for one order: the mandate names it, CIS-8 binds it
 * to the mandate's owner, an external-only agent's id is that key's address, and the order is signed by it.
 */
export async function checkExternalAuthority(
  mandate: { agent: string; owner: string; external?: ExternalRef },
  proof: unknown,
  ctx: Omit<ExternalContext, "agent">,
  reader: ExternalKeyReader | undefined,
): Promise<string[]> {
  const ref = mandate.external;
  const b = await checkExternalBinding(ref, mandate.owner, reader);
  if (!ref || b.issues.includes("mandate_names_no_external_key") || b.issues.includes("external_key_malformed")) return b.issues;
  const issues = [...b.issues];
  if (isExternalAgentId(mandate.agent) && mandate.agent !== externalAgentId(ref)) issues.push("external_agent_id_mismatch");
  issues.push(...checkExternalProof(proof, keyOf(ref), { ...ctx, agent: mandate.agent }));
  return issues;
}

/**
 * Registry-style verdict for an external-only agent (id = CAIP-10 address), so the rest of Signet treats
 * it like a badge: owner = the CIS-8 owner, agentWallet = its `signet.payer`, mandateHash = its
 * `signet.mandate`. `key` is what the agent presents; it must hash to the id's address.
 */
export async function externalVerdict(id: string, key: ExternalKey | undefined, reader: ExternalKeyReader | undefined): Promise<BadgeVerdict> {
  const v: BadgeVerdict = { badge: id, network: reader?.network ?? "unknown", found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: [] };
  if (!key) return { ...v, issues: ["external_key_missing"] };
  const shape = externalKeyIssues(key);
  if (shape.length) return { ...v, issues: shape };
  if (externalAgentId(key) !== id) return { ...v, issues: ["external_agent_id_mismatch"] };
  if (!reader) return { ...v, issues: ["external_key_unverifiable"] };
  let reg: Cis8Registration | undefined;
  try {
    reg = await reader.ownerOfKey(keyOf(key));
  } catch {
    return { ...v, issues: ["external_key_unverifiable"] };
  }
  if (!reg) return { ...v, issues: ["external_key_not_bound"] };
  v.found = true;
  v.active = reg.status === "Active";
  v.owner = reg.owner;
  if (!v.active) v.issues.push("external_key_revoked");
  if (reg.proofScheme !== PERSONAL_SIGN) v.issues.push("external_key_unexpected_proof_scheme");
  const payer = reg.metadata[META_PAYER];
  if (payer) v.agentWallet = payer;
  const mh = reg.metadata[META_MANDATE];
  if (mh && /^[0-9a-f]{64}$/i.test(mh)) v.mandateHash = mh.toLowerCase();
  v.verified = v.active && v.issues.length === 0;
  return v;
}

// ---- CIS-8 wire format (the standard's serialization; pure) ------------------------------------------

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const str = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return Buffer.concat([u32(b.length), b]);
};
const bytes = (b: Uint8Array) => Buffer.concat([u32(b.length), Buffer.from(b)]);

/** ExternalKeyId ::= (namespace: String) (key_type: String) (public_key: Bytestring) */
export function externalKeyIdBytes(k: ExternalKey): Buffer {
  return Buffer.concat([str(k.namespace), str(k.keyType), bytes(Buffer.from(k.publicKey, "hex"))]);
}

/**
 * CIS-8 CanonicalSignedMessage: "CIS-8/v1/canonical" (18) | account (32) | contract index u64 LE |
 * subindex u64 LE | genesis hash (32) | external_namespace String | ExternalKeyId | proof_scheme String.
 * The deployed contract takes external_namespace from the key's own namespace.
 */
export function cis8CanonicalMessage(input: { account: Uint8Array; contract: { index: bigint; subindex: bigint }; genesisHash: Uint8Array; key: ExternalKey; scheme?: string }): Buffer {
  if (input.account.length !== 32 || input.genesisHash.length !== 32) throw new Error("account and genesis hash must be 32 bytes");
  return Buffer.concat([
    Buffer.from("CIS-8/v1/canonical", "ascii"),
    Buffer.from(input.account),
    u64(input.contract.index),
    u64(input.contract.subindex),
    Buffer.from(input.genesisHash),
    str(input.key.namespace),
    externalKeyIdBytes(input.key),
    str(input.scheme ?? PERSONAL_SIGN),
  ]);
}

/** The CIS-8 ownership proof: the external key's personal_sign over the canonical message (65 bytes). */
export function cis8Proof(privateKeyHex: string, canonical: Uint8Array): Buffer {
  return Buffer.from(personalSign(canonical, Buffer.from(privateKeyHex.replace(/^0x/, ""), "hex")));
}

/** RegisterExternalKeyParam ::= ExternalKeyId | Proof (scheme String, signature Bytestring) | m u32 | (key String, value String)^m */
export function registerExternalKeyParam(key: ExternalKey, signature: Uint8Array, metadata: { key: string; value: string }[] = [], scheme = PERSONAL_SIGN): Buffer {
  return Buffer.concat([externalKeyIdBytes(key), str(scheme), bytes(signature), u32(metadata.length), ...metadata.flatMap((m) => [str(m.key), str(m.value)])]);
}

/** RevokeParam / OwnerOfKeyParam ::= ExternalKeyId */
export const ownerOfKeyParam = externalKeyIdBytes;

/**
 * OwnerOfKeyResponse ::= 0 | 1 Registration, where Registration ::= owner (32) | ExternalKeyId |
 * proof_scheme String | m u32 | MetadataEntry^m | status u8 (0 Active, 1 Revoked) | last_updated u64 LE.
 * `account` turns the 32 owner bytes into an address (Base58Check on Concordium).
 */
export function parseOwnerOfKey(buf: Uint8Array, account: (b: Uint8Array) => string): Cis8Registration | undefined {
  const b = Buffer.from(buf);
  let o = 0;
  const need = (n: number) => {
    if (o + n > b.length) throw new Error("ownerOfKey response truncated");
  };
  const take = (n: number) => {
    need(n);
    const s = b.subarray(o, o + n);
    o += n;
    return s;
  };
  const rd32 = () => take(4).readUInt32LE(0);
  const rstr = () => take(rd32()).toString("utf8");
  const tag = take(1)[0];
  if (tag === 0) return undefined;
  if (tag !== 1) throw new Error("bad ownerOfKey tag");
  const owner = account(take(32));
  const namespace = rstr();
  const keyType = rstr();
  const publicKey = take(rd32()).toString("hex");
  const proofScheme = rstr();
  const m = rd32();
  const metadata: Record<string, string> = {};
  for (let i = 0; i < m; i++) {
    const k = rstr();
    metadata[k] = rstr();
  }
  const st = take(1)[0];
  if (st > 1) throw new Error("bad registration status");
  const lastUpdated = Number(take(8).readBigUInt64LE(0));
  return { owner, key: { namespace, keyType, publicKey }, proofScheme, metadata, status: st === 0 ? "Active" : "Revoked", lastUpdated };
}
