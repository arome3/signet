import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import { mandateHash, type Mandate } from "./mandate.js";

/**
 * The mandate as a revocable CIS-4 credential (Concordium Web3 ID registry), and the kill switch.
 *
 * The owner runs a CIS-4 registry (Concordium's template module, already on chain) and registers one
 * credential per mandate version. Its holder key is a fresh Ed25519 key held by the agent; in CIS-4 that
 * key is also the credential's id. The credential's on-chain metadata hash commits to the mandate hash,
 * and the mandate names the registry and holder key, so chain entry and mandate bind each other.
 *
 * Before every settlement the merchant reads the credential's status from chain and requires a fresh
 * signature by the holder key. When the owner revokes the credential (Stop), the next payment is refused
 * everywhere at once, without the agent's cooperation. Fail closed: a status that cannot be read is a no.
 */
export const CREDENTIAL_TYPE = "SignetMandateCredential";
/** Concordium's CIS-4 credential registry template (Web3 ID issuer front end), deployed on testnet. */
export const CIS4_TEMPLATE_MODULE = "9630530e200d01cbf15890eb322e513755df1ba88bc5efac1cbead8002d24857";

export type CredentialState = "active" | "revoked" | "expired" | "not_activated";

export interface CredentialEntryView {
  holderKey: string;
  holderRevocable: boolean;
  /** Milliseconds since the epoch. */
  validFrom: number;
  validUntil?: number;
  metadataUrl: string;
  /** Hex sha256 of the metadata document, as registered. */
  metadataHash?: string;
}

/** Read-only view of CIS-4 registries on chain. Methods return undefined when the chain says nothing. */
export interface CredentialRegistryReader {
  /** The instance's owner (the account that created it, the issuer) and its module reference. */
  registry(address: string): Promise<{ owner: string; module: string } | undefined>;
  status(address: string, holderKey: string): Promise<CredentialState | undefined>;
  /** The status as of a past block (CIS-4 view invoked at that block): was the credential active when the agent paid? */
  statusAt?(address: string, holderKey: string, blockHash: string): Promise<CredentialState | undefined>;
  entry(address: string, holderKey: string): Promise<CredentialEntryView | undefined>;
  /** The registry's issuer public key (hex Ed25519): it signs the AP2 open mandates for this credential. */
  issuerKey?(address: string): Promise<string | undefined>;
}

/** The credential document whose sha256 is registered on chain. Deterministic, so anyone can recompute it. */
export function credentialMetadata(m: Mandate) {
  return {
    type: CREDENTIAL_TYPE,
    title: "Signet spending mandate",
    agent: m.agent,
    owner: m.owner,
    mandateHash: mandateHash(m),
    validUntil: m.validUntil,
  };
}

export function credentialMetadataHash(m: Mandate): string {
  return createHash("sha256").update(canonicalJson(credentialMetadata(m))).digest("hex");
}

export interface CredentialCheckOptions {
  /** Refuse mandates without a credential (merchants that require the kill switch). */
  require?: boolean;
  /** Registry modules trusted to implement CIS-4 honestly. Default: Concordium's template only. */
  modules?: string[];
}

/**
 * Checks the mandate's credential on chain. Returns refusal reasons (empty = active and bound to this
 * mandate). Any read error is `credential_unverifiable`.
 */
export async function checkMandateCredential(m: Mandate, reader: CredentialRegistryReader | undefined, opts: CredentialCheckOptions = {}): Promise<string[]> {
  const ref = m.credential;
  if (!ref) return opts.require ? ["credential_missing"] : [];
  if (!reader) return ["credential_unverifiable"];
  try {
    const reg = await reader.registry(ref.registry);
    if (!reg) return ["credential_unverifiable"];
    const issues: string[] = [];
    if (reg.owner !== m.owner) issues.push("credential_registry_not_owners");
    if (!(opts.modules ?? [CIS4_TEMPLATE_MODULE]).includes(reg.module)) issues.push("credential_registry_untrusted");
    const status = await reader.status(ref.registry, ref.holderKey);
    if (status === undefined) return [...issues, "credential_unverifiable"];
    if (status === "revoked") issues.push("credential_revoked");
    if (status === "expired") issues.push("credential_expired");
    if (status === "not_activated") issues.push("credential_not_active");
    const entry = await reader.entry(ref.registry, ref.holderKey);
    if (!entry) return [...issues, "credential_unverifiable"];
    if (entry.holderKey.toLowerCase() !== ref.holderKey.toLowerCase() || entry.metadataHash?.toLowerCase() !== credentialMetadataHash(m)) issues.push("credential_mandate_mismatch");
    return issues;
  } catch {
    return ["credential_unverifiable"];
  }
}

// ---- Holder key: the agent proves, per order, that it holds the credential ----------------------

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export interface HolderKey {
  /** 32-byte Ed25519 seed, hex. Secret: lives in keys/, never committed or printed. */
  privateKey: string;
  /** 32-byte raw public key, hex (the CIS-4 credential id). */
  publicKey: string;
}

/** Ed25519 private key object from a 32-byte hex seed. */
export function edPrivateKey(seedHex: string) {
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
}

/** Ed25519 public key object from 32 raw bytes (hex). */
export function edPublicKey(pubHex: string) {
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pubHex, "hex")]), format: "der", type: "spki" });
}

export function generateHolderKey(): HolderKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { privateKey: Buffer.from(seed).toString("hex"), publicKey: Buffer.from(pub).toString("hex") };
}

export function holderPublicKey(privateKeyHex: string): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(privateKeyHex, "hex")]), format: "der", type: "pkcs8" });
  return Buffer.from(createPublicKey(key).export({ format: "der", type: "spki" })).subarray(-32).toString("hex");
}

export interface HolderContext {
  /** Merchant badge the proof is for. */
  audience: string;
  orderHash: string;
  session: string;
  nonce: string;
}

export interface HolderProof {
  holderKey: string;
  signature: string;
}

const HOLDER_DOMAIN = "signet-credential-holder/v1";

export function proveHolder(privateKeyHex: string, ctx: HolderContext): HolderProof {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(privateKeyHex, "hex")]), format: "der", type: "pkcs8" });
  const msg = Buffer.from(canonicalJson({ domain: HOLDER_DOMAIN, ...ctx }));
  return { holderKey: holderPublicKey(privateKeyHex), signature: edSign(null, msg, key).toString("hex") };
}

export function checkHolderProof(proof: unknown, holderKey: string, ctx: HolderContext): string[] {
  const p = proof as Partial<HolderProof> | undefined;
  if (!p || typeof p.signature !== "string" || typeof p.holderKey !== "string") return ["credential_holder_proof_missing"];
  if (!/^[0-9a-f]{64}$/i.test(p.holderKey) || p.holderKey.toLowerCase() !== holderKey.toLowerCase()) return ["credential_holder_key_mismatch"];
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(holderKey, "hex")]), format: "der", type: "spki" });
    const msg = Buffer.from(canonicalJson({ domain: HOLDER_DOMAIN, ...ctx }));
    return edVerify(null, msg, key, Buffer.from(p.signature, "hex")) ? [] : ["credential_holder_signature"];
  } catch {
    return ["credential_holder_signature"];
  }
}
