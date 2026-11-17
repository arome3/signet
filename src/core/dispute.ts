import { decodeAnchor } from "./anchor.js";
import { canonicalJson, hashOf, verifyMerkleProof } from "./canonical.js";
import { checkBadgeProof, type BadgeProof } from "./challenge.js";
import { complaintHash, deliveryShortfall, finality, refundMemo, type ClearingRecord, type Complaint } from "./clearing.js";
import { checkApproval, checkApprovals } from "./consent.js";
import { checkDelegationChain, effectiveMandate, type SignedDelegation } from "./delegation.js";
import { buildEvidencePack, type EvidencePack } from "./evidence.js";
import { entryHashValid, type AuditLedger, type InclusionProof, type LedgerEntry } from "./ledger.js";
import { checkSignedMandate, evaluateMandate, mandateHash, type Mandate, type SignedMandate } from "./mandate.js";
import { orderMemo } from "./memo.js";
import type { Order, Receipt, ReceiptProof } from "./protocol.js";
import { buildReceiptProof, verifyReceipt, type ReceiptCheck } from "./receipt.js";
import { signAs, verifySigned, type AccountSignature } from "./signing.js";
import type { AccountProver, AccountVerifier, AgentRegistry, BadgeVerdict, ChainReader, ConsentResult, PresentationChecker } from "./types.js";

/**
 * The dispute file: one portable, signed JSON document with everything a third party (card issuer,
 * arbiter, court) needs to decide two questions about one order without trusting either side:
 *   1. was this payment authorised?  the owner-signed mandate (its hash published on the agent's badge),
 *      the delegation chain if a sub-agent paid, and the owner's approval bound to this order and amount
 *      when the mandate needed one;
 *   2. was it delivered?  the merchant's signed offer (order and promise), the signed receipt with its
 *      Merkle path to an on-chain anchor, the payment transaction with the order memo, the signed
 *      delivery note, and the complaint, refund and ruling records.
 * Plus the exporter's own ledger entries for the order (public parts only, each with its inclusion proof
 * when anchored) and the EU AI Act evidence pack. It is signed by whoever exports it (the agent's or the
 * merchant's badge account) over its canonical hash.
 *
 * Privacy: ledger entries carry public summaries and salted commitments only; private records and their
 * nonces never leave the ledger. The order lines are included on purpose: they are the commercial terms in
 * dispute. Age proofs are left out. Approvals carry the hash of the consent text, not the text.
 *
 * verifyDisputeFile re-runs every check from the file and the chain (fail closed: a check that cannot run
 * is not ok). It needs only an AgentRegistry, an AccountVerifier and a ChainReader, so it runs in a browser
 * over gRPC-web; checking an approval given in the owner's wallet also needs a PresentationChecker (Node).
 */
export type DisputeSide = "agent" | "merchant";

export interface DisputeLedgerProof {
  seq: number;
  anchor: InclusionProof["anchor"];
  path: InclusionProof["path"];
}

export interface DisputeFile {
  v: 1;
  kind: "signet-dispute-file";
  orderId: string;
  exportedAt: string;
  /** Who exported and signed this file. */
  exporter: { side: DisputeSide; badge: string };
  /** Badges and accounts involved, as the signed records below name them. */
  parties: { agent?: string; merchant?: string; owner?: string; payer?: string; payTo?: string };
  network?: string;
  /** Question 1: the owner's authority. */
  authorisation: {
    mandate?: SignedMandate;
    /** A sub-agent paid: the signed links from the mandate's agent down to the payer. */
    delegation?: SignedDelegation[];
    /** The owner's approval of this payment, when the mandate needed one (signature or wallet proof). */
    approval?: ConsentResult;
  };
  /** The merchant's offer: the order (its hash commits to the promise) and the merchant's signature over that hash. */
  offer?: { order: Order; orderHash: string; session?: string; merchantProof?: BadgeProof; x402Offer?: unknown };
  /** The payment transaction and the memo it must carry on chain. */
  payment?: { txHash: string; amount: string; asset: string; memo: string };
  receipt?: Receipt;
  /** The receipt with the merchant's log entry, Merkle path and anchor transaction (once anchored). */
  receiptProof?: ReceiptProof;
  /** Question 2: delivery note, complaint, refund or ruling (each signed), and the owner's approval of the complaint. */
  clearing?: { record: ClearingRecord; complaintApproval?: ConsentResult };
  /** The exporter's own ledger entries for this order (public parts), with inclusion proofs where anchored. */
  ledger: { side: DisputeSide; badge: string; head: string; entries: LedgerEntry[]; proofs: DisputeLedgerProof[] };
  evidence?: EvidencePack;
  /** By an account of the exporter's badge, over { disputeHash }. */
  signature?: AccountSignature;
}

/** Canonical hash of everything but the signature. */
export function disputeHash(f: DisputeFile): string {
  const { signature: _sig, ...body } = f;
  return hashOf(body);
}

export interface DisputeContext {
  side: DisputeSide;
  /** The exporter's badge: the agent's (side "agent") or the merchant's. */
  badge: string;
  /** Agent side: the owner-signed mandate the agent holds. Merchant side: read from its ledger if omitted. */
  mandate?: SignedMandate;
  delegation?: SignedDelegation[];
  /** Agent side: the receipt proof fetched from the merchant (merchant side builds its own). */
  receiptProof?: ReceiptProof;
  /** The clearing record (agent side: as the merchant serves it; merchant side: its own). */
  clearing?: ClearingRecord;
  checkpoint?: string;
  /** Signs the file; must be an account of `badge`. Without it the file is unsigned and fails its export check. */
  signer?: AccountProver;
  now?: Date;
}

/** What the agent keeps beside its counterparty check (private record): the merchant's signed offer. */
export interface OfferRecord {
  merchantProof?: BadgeProof;
  session?: string;
  x402Offer?: unknown;
}

/** What the merchant keeps beside payment_verified (private record): what the agent presented. */
export interface PaymentEvidenceRecord {
  mandate?: SignedMandate;
  delegation?: SignedDelegation[];
  approval?: ConsentResult;
  merchantProof?: BadgeProof;
  session?: string;
}

/** Kept beside the clearing entry that records a complaint (private record). */
export interface ComplaintRecord {
  complaint: Complaint;
  approval?: ConsentResult;
}

/**
 * Builds the dispute file for one order from the exporter's ledger (public entries, plus the private
 * records the exporter itself kept: the order, the receipt, the approvals, the merchant's offer signature).
 * Works for either side: the agent (SignetBuyer's ledger, the receipt proof from the merchant, the clearing
 * record) or the merchant (its ledger and its clearing record).
 */
export async function buildDisputeFile(ledger: AuditLedger, orderId: string, ctx: DisputeContext): Promise<DisputeFile> {
  const now = ctx.now ?? new Date();
  const entries = ledger.all.filter((e) => e.orderId === orderId || (e.type === "agent_action" && e.data.orderId === orderId));
  const priv = <T>(e: LedgerEntry | undefined): T | undefined => (e ? (ledger.privateRecord(e.seq)?.record as T | undefined) : undefined);
  const lastOf = (pred: (e: LedgerEntry) => boolean) => [...entries].reverse().find(pred);

  const request = entries.find((e) => e.type === "request" && e.orderId === orderId);
  const order = priv<Order>(request);
  const receipt = priv<Receipt>(entries.find((e) => e.type === "delivery")) ?? ctx.receiptProof?.receipt;
  const settled = entries.find((e) => e.type === "payment_settled");

  let mandate = ctx.mandate;
  let delegation = ctx.delegation;
  let approval: ConsentResult | undefined;
  let offerRecord: OfferRecord | undefined;
  if (ctx.side === "agent") {
    offerRecord = priv<OfferRecord>(lastOf((e) => e.type === "counterparty_check"));
    approval = priv<ConsentResult>(lastOf((e) => e.type === "consent_result" && e.data.approved === true));
  } else {
    const pv = priv<PaymentEvidenceRecord>(lastOf((e) => e.type === "payment_verified"));
    mandate ??= pv?.mandate;
    delegation ??= pv?.delegation;
    approval = pv?.approval;
    offerRecord = pv ? { merchantProof: pv.merchantProof, session: pv.session } : undefined;
  }
  const complaintRecord = priv<ComplaintRecord>(lastOf((e) => e.type === "clearing" && !!priv<ComplaintRecord>(e)?.complaint));

  const receiptProof = ctx.receiptProof ?? (receipt && ctx.side === "merchant" ? buildReceiptProof(ledger, receipt) : undefined);
  const proofs: DisputeLedgerProof[] = [];
  for (const e of entries) {
    const p = ledger.inclusionProof(e.seq);
    if (p) proofs.push({ seq: e.seq, ...p });
  }
  const orderHash = order ? hashOf(order) : undefined;
  const requestMerchant = typeof request?.data.merchant === "string" ? request.data.merchant : undefined;
  const requestBuyer = typeof request?.data.buyer === "string" ? request.data.buyer : undefined;

  const body: Omit<DisputeFile, "signature"> = {
    v: 1,
    kind: "signet-dispute-file",
    orderId,
    exportedAt: now.toISOString(),
    exporter: { side: ctx.side, badge: ctx.badge },
    parties: {
      agent: ctx.side === "agent" ? ctx.badge : (receipt?.buyer ?? requestBuyer),
      merchant: ctx.side === "merchant" ? ctx.badge : (receipt?.merchant ?? requestMerchant ?? order?.merchant),
      owner: mandate?.mandate.owner,
      payer: receipt?.payer,
      payTo: receipt?.payTo,
    },
    network: receipt?.network ?? (typeof settled?.data.network === "string" ? settled.data.network : undefined),
    authorisation: { mandate, ...(delegation?.length ? { delegation } : {}), approval },
    ...(order && orderHash ? { offer: { order, orderHash, session: offerRecord?.session, merchantProof: offerRecord?.merchantProof, x402Offer: offerRecord?.x402Offer } } : {}),
    ...(receipt
      ? { payment: { txHash: receipt.txHash, amount: receipt.paid, asset: receipt.asset, memo: orderMemo(receipt.orderHash) } }
      : settled && orderHash
        ? { payment: { txHash: String(settled.data.txHash), amount: String(settled.data.amount), asset: String(settled.data.asset), memo: orderMemo(orderHash) } }
        : {}),
    receipt,
    receiptProof,
    ...(ctx.clearing ? { clearing: { record: ctx.clearing, complaintApproval: complaintRecord?.approval } } : {}),
    ledger: { side: ctx.side, badge: ctx.badge, head: ledger.head, entries, proofs },
    ...(mandate ? { evidence: buildEvidencePack(ledger, orderId, { mandate, receiptProof, clearing: ctx.clearing, checkpoint: ctx.checkpoint, now }) } : {}),
  };
  // The canonical form (bigints as strings, undefined fields dropped) is what is hashed, signed and shipped.
  const file = JSON.parse(canonicalJson(body)) as DisputeFile;
  if (ctx.signer) file.signature = await signAs(ctx.signer, "signet-dispute", { disputeHash: disputeHash(file) });
  return file;
}

// ---- verification ------------------------------------------------------------------------------

export interface DisputeCheck {
  check: string;
  ok: boolean;
  detail?: string;
}

/** What the checked records say happened (meaningful only as far as the checks pass). */
export interface DisputeFindings {
  /** within_mandate: no approval was needed; owner_approved: a verified approval; not_shown: neither. */
  authorised: "within_mandate" | "owner_approved" | "not_shown";
  paid?: { amount: string; asset: string; txHash: string };
  delivery: "in_full" | "short" | "not_shown";
  /** Acceptance failures from the signed delivery note vs the order, e.g. "missing:eggs:1". */
  failed: string[];
  /** Price of what the note shows missing (atomic units). */
  shortfallValue?: string;
  outcome: "none" | "disputed" | "refunded" | "rejected";
  refund?: { amount: string; tx?: string; by: string };
  finality?: "provisional" | "final";
}

export interface DisputeVerification {
  ok: boolean;
  checks: DisputeCheck[];
  findings: DisputeFindings;
}

export interface DisputeDeps {
  registry: AgentRegistry;
  verifier: AccountVerifier;
  chain: ChainReader;
  /** Checks approvals given in the owner's wallet; without it they are unverifiable (not ok). */
  checker?: PresentationChecker;
  /** Arbiter accounts the reader trusts; a ruling by any other account is not ok. */
  arbiters?: string[];
}

/** Human labels for every check, in the order they run. */
export const DISPUTE_CHECK_LABELS: Record<string, string> = {
  file_format: "This is a Signet dispute file",
  export_signature: "Signed by the badge account of whoever exported it",
  mandate_signed_by_owner: "The mandate is signed by the agent badge's owner",
  mandate_published_on_badge: "The mandate's hash is the one published on the agent's badge",
  delegation_chain: "The sub-agent's delegation chain is signed and only narrows the mandate",
  order_matches_offer: "The order is the one the merchant offered (hash, merchant, total)",
  merchant_signed_offer: "The merchant's badge account signed the offer for this agent",
  within_mandate: "The order is inside the mandate (asset, hard limit, categories, merchant, validity)",
  owner_approval: "The owner's approval, when needed, is bound to this order and amount",
  receipt_matches_order: "The receipt, payment and order agree (order, amount, parties, mandate)",
  "receipt.receipt_signature": "The merchant signed the receipt",
  "receipt.entry_hash": "The merchant's log entry for the receipt is intact",
  "receipt.entry_commits_to_receipt": "That log entry commits to this exact receipt",
  "receipt.merkle_inclusion": "The entry is inside the anchored batch (Merkle proof)",
  "receipt.anchor_on_chain": "The batch root is anchored on Concordium by the merchant",
  "receipt.payment_on_chain": "The payment is on chain: payer, payee, amount and the order memo",
  "receipt.payer_bound_to_buyer": "The payer is the buyer agent's own account",
  delivery_note_signed: "The merchant signed a delivery note for this order",
  complaint_approved_by_owner: "The owner approved the complaint (bound to the complaint, not the payment)",
  resolution_signed: "The refund or ruling is signed by the merchant or a trusted arbiter",
  refund_on_chain: "The refund is on chain, to the payer, with the order's refund memo",
  ledger_entries_intact: "The exporter's log entries for the order are intact",
  ledger_matches_file: "The log records the same payment, receipt and approval as the file",
  ledger_anchored: "Those entries are anchored on Concordium by the exporter",
  evidence_pack_matches: "The evidence pack is for this order and mandate",
};

const RECEIPT_CHECKS: ReceiptCheck[] = ["receipt_signature", "entry_hash", "entry_commits_to_receipt", "merkle_inclusion", "anchor_on_chain", "payment_on_chain", "payer_bound_to_buyer"];
const PUBLISHED_ISSUES = new Set(["mandate_not_published", "mandate_hash_not_published_value"]);

/**
 * Checks a dispute file against the registry and the chain. Every check runs that applies to the file;
 * any check that cannot run fails. `ok` only if every check passes.
 */
export async function verifyDisputeFile(file: unknown, deps: DisputeDeps): Promise<DisputeVerification> {
  const checks: DisputeCheck[] = [];
  const findings: DisputeFindings = { authorised: "not_shown", delivery: "not_shown", failed: [], outcome: "none" };
  type Result = string | { detail: string } | undefined;
  const run = async (check: string, fn: () => Promise<Result> | Result) => {
    try {
      const r = await fn();
      checks.push(typeof r === "string" ? { check, ok: false, detail: r } : { check, ok: true, ...(r ? { detail: r.detail } : {}) });
    } catch (e) {
      checks.push({ check, ok: false, detail: `check_error:${(e as Error).message}`.slice(0, 160) });
    }
  };
  const done = () => ({ ok: checks.length > 0 && checks.every((c) => c.ok), checks, findings });

  const f = file as DisputeFile;
  const formatIssue =
    !f || typeof f !== "object" || f.v !== 1 || f.kind !== "signet-dispute-file" || typeof f.orderId !== "string" || !f.exporter || (f.exporter.side !== "agent" && f.exporter.side !== "merchant") ||
    typeof f.exporter.badge !== "string" || !f.parties || !f.authorisation || !f.ledger || !Array.isArray(f.ledger.entries) || !Array.isArray(f.ledger.proofs)
      ? "not_a_dispute_file"
      : undefined;
  await run("file_format", () => formatIssue);
  if (formatIssue) return done();

  const verdicts = new Map<string, Promise<BadgeVerdict | undefined>>();
  const badge = (b: string | undefined) => {
    if (!b) return Promise.resolve(undefined);
    if (!verdicts.has(b)) verdicts.set(b, deps.registry.check(b).catch(() => undefined));
    return verdicts.get(b)!;
  };
  const accountsOf = (v: BadgeVerdict | undefined) => [v?.owner, v?.agentWallet].filter((x): x is string => !!x);
  const agent = f.parties.agent;
  const merchantBadge = f.parties.merchant;
  const merchantAccounts = accountsOf(await badge(merchantBadge));
  const exporterAccounts = accountsOf(await badge(f.exporter.badge));
  const sm = f.authorisation.mandate;
  const chainLinks = f.authorisation.delegation;
  const offer = f.offer;
  const order = offer?.order;
  const receipt = f.receipt ?? f.receiptProof?.receipt;
  const paidAt = new Date(receipt?.settledAt ?? order?.createdAt ?? f.exportedAt);
  const record = f.clearing?.record;

  await run("export_signature", async () => {
    if (!f.signature) return "unsigned";
    if (f.exporter.badge !== agent && f.exporter.badge !== merchantBadge) return "exporter_not_a_party";
    if (!exporterAccounts.length) return "exporter_badge_unknown";
    return (await verifySigned(deps.verifier, f.signature, "signet-dispute", { disputeHash: disputeHash(f) }, exporterAccounts)) ? { detail: `${f.exporter.side} ${f.signature.account}` } : "bad_signature";
  });

  // ---- 1. authorisation ----
  const rootAgent = chainLinks?.length ? sm?.mandate?.agent : agent;
  const rootVerdict = await badge(rootAgent);
  const mandateCheck = await checkSignedMandate(sm, { agent: rootAgent ?? "", owner: rootVerdict?.owner, publishedHash: rootVerdict?.mandateHash }, deps.verifier);
  const root: Mandate | undefined = mandateCheck.mandate;
  await run("mandate_signed_by_owner", () => {
    const bad = mandateCheck.issues.filter((i) => !PUBLISHED_ISSUES.has(i));
    return bad.length ? bad.join(",") : { detail: `owner ${root!.owner}` };
  });
  await run("mandate_published_on_badge", () => {
    if (!root) return "mandate_malformed";
    const bad = mandateCheck.issues.filter((i) => PUBLISHED_ISSUES.has(i));
    // A later mandate replaces the published hash; the file then shows the older one is no longer current.
    return bad.length ? bad.join(",") : { detail: `signet.mandate = ${mandateCheck.hash}` };
  });

  let effective = root;
  if (chainLinks?.length) {
    await run("delegation_chain", async () => {
      if (!root) return "mandate_malformed";
      const c = await checkDelegationChain(root, chainLinks, { payer: agent ?? "", badges: async (b) => (await badge(b)) ?? ({ badge: b, found: false, verified: false, issues: ["registry_unreachable"] } as unknown as BadgeVerdict), verifier: deps.verifier, now: paidAt });
      if (c.issues.length) return c.issues.join(",");
      effective = effectiveMandate(root, chainLinks.map((l) => l.delegation));
      return { detail: `${chainLinks.length} link(s) down to ${agent}` };
    });
  }

  await run("order_matches_offer", () => {
    if (!offer || !order) return "offer_missing";
    if (hashOf(order) !== offer.orderHash) return "order_hash_mismatch";
    if (order.id !== f.orderId) return "order_id_mismatch";
    if (order.merchant !== merchantBadge) return "order_merchant_mismatch";
    const sum = order.lines.reduce((s, l) => s + BigInt(l.unitPrice) * BigInt(l.qty), 0n);
    if (sum.toString() !== order.total) return "order_total_not_sum_of_lines";
    return { detail: `${order.lines.length} line(s), total ${order.total} ${order.asset}${order.promise ? `, deliver by ${order.promise.deliverBy}` : ""}` };
  });

  await run("merchant_signed_offer", async () => {
    const p = offer?.merchantProof;
    if (!offer || !p) return "merchant_offer_signature_missing";
    if (p.badge !== merchantBadge) return "proof_badge_not_merchant";
    if (!merchantAccounts.length) return "merchant_badge_unknown";
    // The challenge expired minutes after the offer; the signature and its binding are what count now.
    const issues = (await checkBadgeProof(p, { audience: agent ?? "", orderHash: offer.orderHash, nonce: String(p.challenge?.nonce), session: offer.session ?? String(p.challenge?.session) }, merchantAccounts, deps.verifier)).filter((i) => i !== "challenge_expired");
    return issues.length ? issues.join(",") : { detail: `signed by ${p.account}` };
  });

  // The mandate's own decision on this order. Spend-dependent limits (daily, velocity, split) depend on other
  // payments: the decision recorded in the ledger at the time stands for them.
  const ledgerAskedOwner = f.ledger.entries.some(
    (e) => (e.type === "mandate_check" && e.data?.decision === "consent") || (e.type === "payment_verified" && e.data?.mandateDecision === "consent") || e.type === "consent_requested",
  );
  let approvalNeeded = ledgerAskedOwner;
  let withinMandate = false;
  await run("within_mandate", async () => {
    if (!effective) return "mandate_malformed";
    if (!order) return "offer_missing";
    const mv = await badge(merchantBadge);
    const ev = evaluateMandate(
      effective,
      { merchant: { badge: merchantBadge ?? "", verified: !!mv?.verified, business: mv?.ownerKind === "business" }, asset: order.asset, amount: BigInt(order.total), categories: order.categories, description: order.lines.map((l) => `${l.qty}x ${l.name}`).join(", ") },
      0n,
      paidAt,
      { paymentsLastHour: 0, recent: [] },
    );
    if (ev.decision === "deny") return ev.reasons.join(",");
    if (ev.decision === "consent") approvalNeeded = true;
    withinMandate = !approvalNeeded;
    return { detail: approvalNeeded ? `needs the owner's approval${ev.decision === "consent" ? `: ${ev.reasons.join(", ")}` : " (recorded in the ledger)"}` : "inside the limits; no approval needed" };
  });

  let approved = false;
  await run("owner_approval", async () => {
    const a = f.authorisation.approval;
    if (!a && !approvalNeeded) return { detail: "not needed" };
    if (!root || !offer || !order) return "approval_context_missing";
    const r = await checkApprovals(a, root, { owner: root.owner, agent: agent ?? "", orderHash: offer.orderHash, merchant: merchantBadge ?? "", amount: order.total, asset: order.asset }, deps.verifier, deps.checker);
    if (r.issues.length) return r.issues.join(",");
    approved = true;
    return { detail: `${a!.method}: ${a!.ownerSignature ? "signed by the owner's account" : "proof from the owner's wallet"}${a!.quorum?.length ? ` (+${a!.quorum.length} director(s))` : ""}` };
  });

  // ---- payment and receipt ----
  await run("receipt_matches_order", () => {
    if (!receipt) return "receipt_missing";
    if (receipt.orderId !== f.orderId) return "receipt_order_id_mismatch";
    if (!offer || receipt.orderHash !== offer.orderHash) return "receipt_order_hash_mismatch";
    if (!order || receipt.paid !== order.total || receipt.asset !== order.asset) return "receipt_amount_mismatch";
    if (receipt.buyer !== agent || receipt.merchant !== merchantBadge) return "receipt_parties_mismatch";
    if (f.parties.payer !== undefined && f.parties.payer !== receipt.payer) return "payer_mismatch";
    if (receipt.mandateHash !== undefined && (!root || receipt.mandateHash !== mandateHash(root))) return "receipt_mandate_mismatch";
    if (f.receipt && f.receiptProof && hashOf(f.receipt) !== hashOf(f.receiptProof.receipt)) return "receipt_proof_for_another_receipt";
    const p = f.payment;
    if (!p || p.txHash !== receipt.txHash || p.amount !== receipt.paid || p.asset !== receipt.asset || p.memo !== orderMemo(receipt.orderHash)) return "payment_mismatch";
    if (f.network !== undefined && f.network !== receipt.network) return "network_mismatch";
    return { detail: `${receipt.paid} ${receipt.asset}, tx ${receipt.txHash}` };
  });

  const rv = f.receiptProof ? await verifyReceipt(f.receiptProof, deps) : undefined;
  for (const c of RECEIPT_CHECKS) {
    const r = rv?.checks[c];
    checks.push(r ? { check: `receipt.${c}`, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) } : { check: `receipt.${c}`, ok: false, detail: "no_receipt_proof (not anchored yet?)" });
  }
  if (receipt && rv?.checks.payment_on_chain.ok) findings.paid = { amount: receipt.paid, asset: receipt.asset, txHash: receipt.txHash };
  if (approved && approvalNeeded) findings.authorised = "owner_approved";
  else if (withinMandate && !approvalNeeded) findings.authorised = "within_mandate";

  // ---- 2. delivery and clearing ----
  const note = record?.delivery?.note;
  await run("delivery_note_signed", async () => {
    const d = record?.delivery;
    if (!d) return "no_signed_delivery_note";
    if (record!.orderId !== f.orderId || (offer && record!.orderHash !== offer.orderHash)) return "clearing_record_not_for_this_order";
    if (d.note.orderId !== f.orderId || !offer || d.note.orderHash !== offer.orderHash) return "note_not_for_this_order";
    if (!(await verifySigned(deps.verifier, d.merchantSignature, "signet-delivery", d.note, merchantAccounts))) return "bad_merchant_signature";
    if (order) {
      const s = deliveryShortfall(order, d.note);
      findings.delivery = s.failed.length ? "short" : "in_full";
      findings.failed = s.failed;
      if (s.refund > 0n) findings.shortfallValue = s.refund.toString();
    }
    return { detail: `delivered ${d.note.deliveredAt}: ${findings.failed.length ? findings.failed.join(", ") : "in full"}` };
  });

  const complaint = record?.complaint;
  if (complaint) {
    findings.outcome = "disputed";
    await run("complaint_approved_by_owner", async () => {
      if (!offer || complaint.orderId !== f.orderId || complaint.orderHash !== offer.orderHash) return "complaint_not_for_this_order";
      if (!root) return "mandate_malformed";
      const a = f.clearing?.complaintApproval;
      if (!a) return "complaint_approval_missing";
      const r = await checkApproval(a, { owner: root.owner, agent: agent ?? "", orderHash: complaintHash(complaint), merchant: merchantBadge ?? "", amount: complaint.refund, asset: complaint.asset }, deps.verifier, deps.checker);
      return r.issues.length ? r.issues.join(",") : { detail: `refund of ${complaint.refund} ${complaint.asset} asked for ${complaint.failed.join(", ")}` };
    });
  }

  const sr = record?.resolution;
  if (sr) {
    const r = sr.resolution;
    await run("resolution_signed", async () => {
      if (!r || !offer || r.orderId !== f.orderId || r.orderHash !== offer.orderHash) return "resolution_not_for_this_order";
      if (!complaint || r.complaintHash !== complaintHash(complaint)) return "resolution_not_for_this_complaint";
      if (r.by === "merchant") return (await verifySigned(deps.verifier, sr.signature, "signet-resolution", r, merchantAccounts)) ? { detail: `${r.outcome} by the merchant: ${r.reason}` } : "bad_merchant_signature";
      if (r.by !== "arbiter") return "resolution_by_unknown_party";
      if (!(await verifySigned(deps.verifier, sr.signature, "signet-resolution", r))) return "bad_arbiter_signature";
      // A valid signature only says who ruled; whether that arbiter counts is the reader's call.
      if (!deps.arbiters?.includes(sr.signature.account)) return `arbiter_not_trusted:${sr.signature.account}`;
      return { detail: `${r.outcome} by arbiter ${sr.signature.account}: ${r.reason}` };
    });
    findings.outcome = r?.outcome === "refunded" ? "refunded" : r?.outcome === "rejected" ? "rejected" : findings.outcome;
    // A merchant's own refund names its transaction in the signed resolution; an arbiter rules first and the
    // merchant's record names the transaction it then paid. Either way the chain decides.
    const refundTx = r?.refundTx ?? [...(record?.history ?? [])].reverse().find((h) => h.state === "refunded")?.ref;
    if (r?.outcome === "refunded") findings.refund = { amount: r.refund, tx: refundTx, by: r.by };
    if (r?.outcome === "refunded" || refundTx) {
      await run("refund_on_chain", async () => {
        if (!refundTx) return "refund_tx_missing";
        if (!offer || !receipt) return "receipt_missing";
        const transfers = await deps.chain.transfers(refundTx);
        if (!transfers) return "refund_tx_not_found";
        const hits = transfers.filter((t) => merchantAccounts.includes(t.from) && t.to === receipt.payer && t.asset === receipt.asset && t.amount === r.refund);
        if (!hits.length) return "refund_does_not_match";
        return hits.some((t) => t.memo === refundMemo(offer.orderHash)) ? { detail: `${r.refund} ${receipt.asset} to ${receipt.payer}` } : "refund_memo_not_order";
      });
    }
  }
  if (record?.provisionalUntil) findings.finality = finality(record);

  // ---- the exporter's ledger ----
  const entries = f.ledger.entries;
  await run("ledger_entries_intact", () => {
    if (f.ledger.side !== f.exporter.side || f.ledger.badge !== f.exporter.badge) return "ledger_not_the_exporters";
    if (!entries.length) return "no_entries";
    const bad = entries.filter((e) => !entryHashValid(e)).map((e) => e?.seq);
    if (bad.length) return `entry_hash_mismatch:${bad.join(",")}`;
    const other = entries.filter((e) => e.orderId !== f.orderId && e.data?.orderId !== f.orderId).map((e) => e.seq);
    if (other.length) return `entry_for_another_order:${other.join(",")}`;
    return { detail: `${entries.length} entries` };
  });

  await run("ledger_matches_file", () => {
    const issues: string[] = [];
    const settled = entries.filter((e) => e.type === "payment_settled");
    if (receipt && !settled.some((e) => e.data.txHash === receipt.txHash && e.data.amount === receipt.paid)) issues.push("no_settlement_entry_for_receipt");
    if (receipt && !entries.some((e) => e.type === "delivery" && e.data.receiptHash === hashOf(receipt))) issues.push("no_delivery_entry_for_receipt");
    const a = f.authorisation.approval;
    if (a) {
      const recorded = entries.some(
        (e) => (e.type === "consent_result" && e.data.approved === true && e.data.textHash === a.textHash) || (e.type === "payment_verified" && (e.data.consent as { textHash?: string } | undefined)?.textHash === a.textHash),
      );
      if (!recorded) issues.push("approval_not_in_ledger");
    }
    return issues.length ? issues.join(",") : { detail: "payment, receipt and approval recorded" };
  });

  await run("ledger_anchored", async () => {
    const bySeq = new Map(entries.map((e) => [e.seq, e]));
    const proven = new Set<number>();
    const txs = new Map<string, Promise<{ sender: string; data: Uint8Array } | undefined>>();
    for (const p of f.ledger.proofs) {
      const e = bySeq.get(p.seq);
      const a = p.anchor;
      if (!e || !a) return `proof_for_unknown_entry:${p.seq}`;
      if (!(a.from <= e.seq && e.seq < a.to) || !verifyMerkleProof(e.hash, p.path, a.root, e.seq - a.from, a.to - a.from)) return `path_does_not_reach_root:${e.seq}`;
      if (a.network !== deps.chain.network) return "network_mismatch";
      if (!txs.has(a.txHash)) txs.set(a.txHash, deps.chain.registeredData(a.txHash));
      const tx = await txs.get(a.txHash)!;
      if (!tx) return `anchor_tx_not_found:${a.txHash}`;
      if (!exporterAccounts.includes(tx.sender)) return "anchor_sender_not_exporter";
      const on = decodeAnchor(tx.data);
      if (on.root !== a.root || on.from !== a.from || on.to !== a.to) return "anchor_contents_mismatch";
      proven.add(e.seq);
    }
    const missing = entries.filter((e) => !proven.has(e.seq)).map((e) => e.seq);
    if (missing.length) return `not_anchored:${missing.join(",")}`;
    return { detail: `${proven.size} entries in ${txs.size} anchor(s)` };
  });

  if (f.evidence) {
    await run("evidence_pack_matches", () => {
      const p = f.evidence!;
      if (p.orderId !== f.orderId) return "evidence_for_another_order";
      if (!root || p.authorisation?.mandateHash !== mandateHash(root)) return "evidence_for_another_mandate";
      if (p.verification?.ledgerHead !== f.ledger.head) return "evidence_ledger_head_mismatch";
      if (receipt && p.money && p.money.txHash !== receipt.txHash) return "evidence_payment_mismatch";
      return { detail: `generated ${p.generatedAt}; keep until ${p.retainUntil.slice(0, 10)}` };
    });
  }

  return done();
}

