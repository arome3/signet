import { createHash } from "node:crypto";
import { hashOf } from "./canonical.js";
import { finality, refundMemo, type ClearingRecord } from "./clearing.js";
import { credentialMetadataHash, type CredentialRegistryReader, type CredentialState } from "./credential.js";
import { checkExternalBinding, externalVerdict, isExternalAgentId, keyOf, META_MANDATE, type ExternalKeyReader } from "./external-agent.js";
import { mandateHash, type SignedMandate } from "./mandate.js";
import { orderMemo } from "./memo.js";
import type { ReceiptProof } from "./protocol.js";
import { verifyReceipt, type ReceiptCheck } from "./receipt.js";
import { verifySigned } from "./signing.js";
import { cosignatureTime, leafHash, logSignatureValid, parseCheckpointBody, parseNote, parseVkey, verifyInclusion, type Ed25519Verify } from "./tlog.js";
import type { AccountVerifier, AgentRegistry, BadgeVerdict, ChainReader } from "./types.js";

/**
 * The trust card: everything a stranger needs to decide whether one payment was what it claims, checked
 * against the chain and pinned keys only. The merchant serves the material at GET /r/<receipt-hash>
 * (a "trust bundle"); the public verifier at signet.arnen.ai/r/<receipt-hash> fetches and checks it in the
 * browser. Four parts, each check pass or fail, and a check that cannot run fails:
 *   1. receipt: the seven receipt checks (signature, log entry, Merkle path, anchor, payment, payer);
 *   2. log: the receipt's entry is in a checkpoint of the merchant's transparency log, signed by the log,
 *      cosigned by a witness whose key the reader pinned, and anchored on chain by the merchant;
 *   3. authority: both badges active now, the mandate the receipt names, and its credential's status at
 *      the block the payment finalized in (the owner had not pressed Stop when the agent paid). An external
 *      agent (an EVM key, CAIP-10 id) has no badge: its key's CIS-8 binding to the owner stands in for the
 *      badge, and that binding, unchanged since before the payment, stands in for the credential;
 *   4. clearing: every step after payment (hold, delivery, capture, refund), each with its signature or
 *      transaction checked.
 */
export interface TrustBundle {
  v: 1;
  kind: "signet-trust-bundle";
  proof: ReceiptProof;
  /** The owner-signed mandate the merchant checked (its hash is in the signed receipt). */
  mandate?: SignedMandate;
  /** The merchant's witnessed log: a checkpoint covering the receipt's entry and the inclusion proof. */
  log?: { vkey: string; note: string; inclusion: string[]; anchorTx?: string };
  /** The order's clearing record as the merchant keeps it. */
  clearing?: ClearingRecord;
}

export type TrustSection = "receipt" | "log" | "authority" | "clearing";

export interface TrustCheck {
  section: TrustSection;
  check: string;
  ok: boolean;
  detail?: string;
  /** The transaction this check read, for an explorer link. */
  tx?: string;
}

export interface ClearingStep {
  step: "paid" | "held" | "delivered" | "captured" | "released" | "disputed" | "refunded" | "rejected";
  at?: string;
  tx?: string;
  /** Whether the step's own evidence checked out; "shown" steps have nothing to check (e.g. a complaint). */
  status: "checked" | "failed" | "shown";
}

export interface TrustCard {
  ok: boolean;
  receiptHash: string;
  checks: TrustCheck[];
  clearing: ClearingStep[];
  credential?: { atPayment?: CredentialState; now?: CredentialState; block?: string };
  witnesses: { vkey: string; time: number }[];
  merchant?: BadgeVerdict;
  buyer?: BadgeVerdict;
  finality?: "provisional" | "final";
}

export interface TrustDeps {
  registry: AgentRegistry;
  verifier: AccountVerifier;
  chain: ChainReader;
  /** CIS-4 registries; without `statusAt` the status at payment cannot be read and that check fails. */
  credentials?: CredentialRegistryReader;
  /** Witness keys the reader trusts (C2SP vkeys, cosignature/v1). None pinned: the witness check fails. */
  witnessVkeys: string[];
  ed25519: Ed25519Verify;
  /** The CIS-8 contract the reader trusts, for external agents (EVM keys bound to their owner). None: they fail. */
  external?: ExternalKeyReader;
  /** EVM receipts: the merchant's listed address on that network. */
  listedPayTo?: (merchantBadge: string, network: string) => string | undefined;
  now?: Date;
}

export const TRUST_LABELS: Record<string, string> = {
  "receipt.link": "This is the receipt the link names (its hash)",
  "receipt.receipt_signature": "The merchant signed this receipt",
  "receipt.entry_hash": "The merchant's log entry is intact",
  "receipt.entry_commits_to_receipt": "That log entry commits to this exact receipt",
  "receipt.merkle_inclusion": "The entry is inside the anchored batch (Merkle proof)",
  "receipt.anchor_on_chain": "The batch root is anchored on Concordium by the merchant",
  "receipt.payment_on_chain": "The payment is on chain: payer, payee, amount and the order memo",
  "receipt.payer_bound_to_buyer": "The payer is the buyer agent's own account",
  "log.checkpoint_signed": "A checkpoint of the merchant's transparency log, signed by the log",
  "log.entry_in_checkpoint": "The receipt's entry is in that checkpoint (RFC 9162 inclusion proof)",
  "log.witness_cosigned": "A witness you trust cosigned the checkpoint (it only cosigns a log that never forked)",
  "log.checkpoint_anchored": "The cosigned checkpoint is anchored on Concordium by the merchant",
  "authority.merchant_badge": "The merchant's badge is active in the agent registry",
  "authority.buyer_badge": "The buyer agent's badge is active in the agent registry",
  "authority.mandate_matches_receipt": "The owner signed the mandate the receipt names",
  "authority.buyer_key": "The buyer agent's key is bound to its owner on Concordium (CIS-8)",
  "authority.credential_at_payment": "The mandate's credential was active in the block the payment finalized in",
  "authority.binding_at_payment": "That binding was in place, unchanged, when the payment finalized",
  "clearing.record_for_order": "The clearing record is for this order",
  "clearing.delivery_note": "The merchant signed the delivery note",
  "clearing.capture_on_chain": "The capture moved the agreed amount from the hold to the merchant, for this order",
  "clearing.refund_on_chain": "The refund is on chain, to the payer, with the order's refund memo",
  "clearing.resolution_signed": "The outcome is signed by the merchant or an arbiter",
};

const RECEIPT_CHECKS: ReceiptCheck[] = ["receipt_signature", "entry_hash", "entry_commits_to_receipt", "merkle_inclusion", "anchor_on_chain", "payment_on_chain", "payer_bound_to_buyer"];

/** The link a receipt's trust card lives at: `<verifier>/r/<receipt-hash>?m=<merchant origin>`. */
export function trustCardLink(verifierBase: string, receiptHash: string, merchantOrigin?: string): string {
  const base = verifierBase.replace(/\/+$/, "");
  return `${base}/r/${receiptHash}${merchantOrigin ? `?m=${encodeURIComponent(merchantOrigin)}` : ""}`;
}

export function isTrustBundle(v: unknown): v is TrustBundle {
  return !!v && typeof v === "object" && (v as TrustBundle).kind === "signet-trust-bundle" && (v as TrustBundle).v === 1 && !!(v as TrustBundle).proof?.receipt;
}

/**
 * Checks a trust bundle. With `expectHash` (from the link), the receipt must hash to it. Every check that
 * applies runs; `ok` only if all pass.
 */
export async function verifyTrustBundle(bundle: unknown, deps: TrustDeps, expectHash?: string): Promise<TrustCard> {
  const checks: TrustCheck[] = [];
  const clearingSteps: ClearingStep[] = [];
  const witnesses: { vkey: string; time: number }[] = [];
  type Result = string | { detail?: string; tx?: string } | undefined;
  const run = async (section: TrustSection, check: string, fn: () => Promise<Result> | Result) => {
    try {
      const r = await fn();
      checks.push(typeof r === "string" ? { section, check, ok: false, detail: r } : { section, check, ok: true, ...(r?.detail ? { detail: r.detail } : {}), ...(r?.tx ? { tx: r.tx } : {}) });
    } catch (e) {
      checks.push({ section, check, ok: false, detail: `check_error:${(e as Error).message}`.slice(0, 160) });
    }
    return checks.at(-1)!.ok;
  };

  const b = bundle as TrustBundle;
  if (!isTrustBundle(b)) {
    checks.push({ section: "receipt", check: "receipt.link", ok: false, detail: "not_a_trust_bundle" });
    return { ok: false, receiptHash: "", checks, clearing: [], witnesses };
  }
  const proof = b.proof;
  const r = proof.receipt;
  const receiptHash = hashOf(r);
  // An external agent (CAIP-10 id) resolves through CIS-8 with the key its mandate names, so the receipt
  // and authority checks below see the owner and the paying account the owner set (signet.payer).
  const extRef = b.mandate?.mandate?.external;
  const external = isExternalAgentId(r.buyer);
  if (external) {
    const badges = deps.registry;
    const registry: AgentRegistry = { check: (id) => (id === r.buyer ? externalVerdict(id, extRef ? keyOf(extRef) : undefined, deps.external) : badges.check(id)) };
    deps = { ...deps, registry };
  }

  // ---- 1. receipt ----
  if (expectHash !== undefined) await run("receipt", "receipt.link", () => (receiptHash === expectHash.toLowerCase() ? undefined : "receipt_hash_not_link"));
  const rv = await verifyReceipt(proof, deps);
  for (const c of RECEIPT_CHECKS) {
    const v = rv.checks[c];
    checks.push({ section: "receipt", check: `receipt.${c}`, ok: v.ok, ...(v.detail ? { detail: v.detail } : {}), ...(c === "payment_on_chain" ? { tx: r.txHash } : c === "anchor_on_chain" ? { tx: proof.anchor?.txHash } : {}) });
  }

  const [merchant, buyer] = await Promise.all([deps.registry.check(r.merchant).catch(() => undefined), deps.registry.check(r.buyer).catch(() => undefined)]);
  const merchantAccounts = [merchant?.owner, merchant?.agentWallet].filter((x): x is string => !!x);

  // ---- 2. witnessed log ----
  const log = b.log;
  let note: ReturnType<typeof parseNote> | undefined;
  let cp: ReturnType<typeof parseCheckpointBody> | undefined;
  await run("log", "log.checkpoint_signed", async () => {
    if (!log?.note || !log.vkey) return "no_checkpoint";
    note = parseNote(log.note);
    cp = parseCheckpointBody(note.text);
    if (parseVkey(log.vkey).name !== cp.origin) return "log_key_not_for_origin";
    if (!(await logSignatureValid(note, log.vkey, deps.ed25519))) return "bad_log_signature";
    return { detail: `${cp.origin}, ${cp.size} entries` };
  });
  await run("log", "log.entry_in_checkpoint", () => {
    if (!cp) return "no_checkpoint";
    const e = proof.entry;
    if (!(Number.isInteger(e?.seq) && e.seq >= 0 && e.seq < cp.size)) return "entry_not_in_checkpoint_range";
    const path = (log!.inclusion ?? []).map((l) => Buffer.from(l, "base64"));
    return verifyInclusion(leafHash(Buffer.from(e.hash, "hex")), e.seq, cp.size, path, cp.root) ? { detail: `entry ${e.seq} of ${cp.size}` } : "inclusion_proof_failed";
  });
  await run("log", "log.witness_cosigned", async () => {
    if (!note) return "no_checkpoint";
    if (!deps.witnessVkeys.length) return "no_witness_pinned";
    for (const k of deps.witnessVkeys) {
      const t = await cosignatureTime(note, k, deps.ed25519).catch(() => undefined);
      if (t !== undefined) witnesses.push({ vkey: k, time: t });
    }
    if (!witnesses.length) return "not_cosigned_by_a_pinned_witness";
    return { detail: witnesses.map((w) => `${w.vkey.split("+")[0]} at ${new Date(w.time * 1000).toISOString()}`).join("; ") };
  });
  await run("log", "log.checkpoint_anchored", async () => {
    if (!log?.note) return "no_checkpoint";
    if (!log.anchorTx) return "checkpoint_not_anchored";
    const tx = await deps.chain.registeredData(log.anchorTx);
    if (!tx) return "anchor_tx_not_found";
    if (!merchantAccounts.includes(tx.sender)) return "anchor_sender_not_merchant";
    const want = createHash("sha256").update(log.note).digest("hex");
    return Buffer.from(tx.data).toString("hex") === want ? { tx: log.anchorTx } : "anchor_is_not_this_checkpoint";
  });

  // ---- 3. authority ----
  await run("authority", "authority.merchant_badge", () => (merchant?.verified ? { detail: "active, card hash matches" } : (merchant?.issues.join(",") || "merchant_badge_unknown")));
  await run("authority", external ? "authority.buyer_key" : "authority.buyer_badge", () =>
    buyer?.verified ? { detail: `${external ? `CIS-8 ${deps.external?.registry}, active` : "active"}${buyer.mandateHash ? `, mandate ${buyer.mandateHash.slice(0, 12)}…` : ""}` } : buyer?.issues.join(",") || "buyer_badge_unknown",
  );
  const m = b.mandate?.mandate;
  await run("authority", "authority.mandate_matches_receipt", async () => {
    if (!m) return "mandate_not_shown";
    if (!r.mandateHash || mandateHash(m) !== r.mandateHash) return "mandate_not_the_receipts";
    if (m.owner !== buyer?.owner) return "mandate_owner_not_badge_owner";
    return (await verifySigned(deps.verifier, b.mandate!.ownerSignature, "signet-mandate", { mandateHash: r.mandateHash }, [m.owner])) ? { detail: `owner ${m.owner}` } : "bad_owner_signature";
  });
  let credential: TrustCard["credential"];
  if (external)
    await run("authority", "authority.binding_at_payment", async () => {
      if (!m || !r.mandateHash || mandateHash(m) !== r.mandateHash) return "mandate_not_shown";
      if (!deps.chain.txBlock) return "binding_at_payment_unverifiable";
      const block = await deps.chain.txBlock(r.txHash);
      if (!block) return "payment_block_unknown";
      const bind = await checkExternalBinding(m.external, m.owner, deps.external);
      if (bind.issues.length || !bind.registration) return bind.issues.join(",") || "external_key_not_bound";
      // CIS-8 keeps only the current state: a binding last changed before the payment was in place then.
      // Changed since (revoked and re-bound, new metadata): its state at payment cannot be read, so fail.
      if (bind.registration.lastUpdated > block.time) return "binding_changed_since_payment";
      if (bind.registration.metadata[META_MANDATE]?.toLowerCase() !== r.mandateHash) return "binding_names_another_mandate";
      return { detail: `in place at block ${block.height}, last changed ${new Date(bind.registration.lastUpdated).toISOString().slice(0, 10)}` };
    });
  else await run("authority", "authority.credential_at_payment", async () => {
    if (!m || !r.mandateHash || mandateHash(m) !== r.mandateHash) return "mandate_not_shown";
    const ref = m.credential;
    if (!ref) return "mandate_has_no_credential";
    if (!deps.credentials?.statusAt || !deps.chain.txBlock) return "credential_status_at_block_unverifiable";
    const block = await deps.chain.txBlock(r.txHash);
    if (!block) return "payment_block_unknown";
    const reg = await deps.credentials.registry(ref.registry);
    if (!reg || reg.owner !== m.owner) return "credential_registry_not_owners";
    const entry = await deps.credentials.entry(ref.registry, ref.holderKey);
    if (!entry || entry.metadataHash?.toLowerCase() !== credentialMetadataHash(m)) return "credential_mandate_mismatch";
    const atPayment = await deps.credentials.statusAt(ref.registry, ref.holderKey, block.hash);
    const now = await deps.credentials.status(ref.registry, ref.holderKey).catch(() => undefined);
    credential = { atPayment, now, block: block.hash };
    if (atPayment !== "active") return `credential_${atPayment ?? "unverifiable"}_at_payment`;
    return { detail: `active at block ${block.height}${now && now !== "active" ? `; ${now} since` : ""}` };
  });

  // ---- 4. clearing ----
  const rec = b.clearing;
  if (r.hold) clearingSteps.push({ step: "held", at: r.settledAt, tx: r.txHash, status: rv.checks.payment_on_chain.ok ? "checked" : "failed" });
  else clearingSteps.push({ step: "paid", at: r.settledAt, tx: r.txHash, status: rv.checks.payment_on_chain.ok ? "checked" : "failed" });
  if (rec) {
    const forOrder = await run("clearing", "clearing.record_for_order", () => (rec.orderId === r.orderId && rec.orderHash === r.orderHash ? { detail: `state ${rec.state}` } : "clearing_record_not_for_this_order"));
    if (forOrder) {
      if (rec.delivery) {
        const ok = await run("clearing", "clearing.delivery_note", async () => {
          const d = rec.delivery!;
          if (d.note.orderId !== r.orderId || d.note.orderHash !== r.orderHash) return "note_not_for_this_order";
          return (await verifySigned(deps.verifier, d.merchantSignature, "signet-delivery", d.note, merchantAccounts)) ? { detail: d.note.lines.map((l) => `${l.qty}x ${l.sku}`).join(", ") } : "bad_merchant_signature";
        });
        clearingSteps.push({ step: "delivered", at: rec.delivery.note.deliveredAt, status: ok ? "checked" : "failed" });
      }
      const h = rec.hold;
      if (h?.captured !== undefined) {
        const ok = await run("clearing", "clearing.capture_on_chain", async () => {
          if (BigInt(h.captured!) === 0n) return { detail: "nothing captured" };
          if (!h.captureTx) return "capture_tx_missing";
          if (BigInt(h.captured!) > BigInt(r.paid)) return "captured_more_than_held";
          const t = await deps.chain.transfers(h.captureTx);
          if (!t) return "capture_tx_not_found";
          const hit = t.some((x) => x.from === r.payer && x.to === r.payTo && x.asset === r.asset && x.amount === h.captured && (!x.viaLock || x.viaLock === h.lockId) && x.memo === orderMemo(r.orderHash));
          return hit ? { detail: `${h.captured} of ${r.paid}`, tx: h.captureTx } : "capture_does_not_match";
        });
        clearingSteps.push({ step: "captured", tx: h.captureTx, at: rec.history.find((x) => x.state === "captured")?.at, status: ok ? "checked" : "failed" });
        if (h.releaseTx) clearingSteps.push({ step: "released", tx: h.releaseTx, status: "shown" });
      }
      if (rec.complaint) clearingSteps.push({ step: "disputed", at: rec.complaint.filedAt, status: "shown" });
      const sr = rec.resolution;
      if (sr) {
        const res = sr.resolution;
        const signedOk = await run("clearing", "clearing.resolution_signed", async () => {
          if (res.orderId !== r.orderId || res.orderHash !== r.orderHash) return "resolution_not_for_this_order";
          if (res.by === "merchant") return (await verifySigned(deps.verifier, sr.signature, "signet-resolution", res, merchantAccounts)) ? { detail: `${res.outcome} by the merchant` } : "bad_merchant_signature";
          // An arbiter's signature says who ruled; the arbiter is the one the merchant's signed offer named (in the order hash).
          if (rec.promise?.arbiter && sr.signature.account !== rec.promise.arbiter) return "arbiter_not_the_one_named";
          return (await verifySigned(deps.verifier, sr.signature, "signet-resolution", res)) ? { detail: `${res.outcome} by arbiter ${sr.signature.account}` } : "bad_arbiter_signature";
        });
        const refundTx = res.refundTx ?? [...rec.history].reverse().find((x) => x.state === "refunded")?.ref;
        if (res.outcome === "refunded") {
          const ok = await run("clearing", "clearing.refund_on_chain", async () => {
            if (!refundTx) return "refund_tx_missing";
            const t = await deps.chain.transfers(refundTx);
            if (!t) return "refund_tx_not_found";
            const hit = t.some((x) => merchantAccounts.includes(x.from) && x.to === r.payer && x.asset === r.asset && x.amount === res.refund && x.memo === refundMemo(r.orderHash));
            return hit ? { detail: `${res.refund} ${r.asset} to ${r.payer}`, tx: refundTx } : "refund_does_not_match";
          });
          clearingSteps.push({ step: "refunded", at: res.decidedAt, tx: refundTx, status: ok && signedOk ? "checked" : "failed" });
        } else clearingSteps.push({ step: "rejected", at: res.decidedAt, status: signedOk ? "checked" : "failed" });
      }
    }
  }

  return {
    ok: checks.length > 0 && checks.every((c) => c.ok),
    receiptHash,
    checks,
    clearing: clearingSteps,
    credential,
    witnesses,
    merchant,
    buyer,
    ...(rec?.provisionalUntil ? { finality: finality(rec, deps.now) } : {}),
  };
}
