import { hashOf } from "./canonical.js";
import type { ClearingRecord } from "./clearing.js";
import type { AuditLedger, LedgerEntry } from "./ledger.js";
import { formatAmount, mandateHash, type SignedMandate } from "./mandate.js";
import type { ReceiptProof } from "./protocol.js";

/**
 * Evidence pack for one order, built to the EU AI Act's high-risk logging and oversight standard and
 * offered as voluntary good practice: a shopping agent is most likely not high-risk under Annex III, and
 * Annex III duties apply only from 2 Dec 2027 after the Digital Omnibus (Regulation 2026/1744).
 *
 * It answers who authorised what (mandate, credential, owner approvals), what the agent did (every tool
 * call and decision with its reason, refusals included), what moved (transaction, clearing), and how to
 * check it without trusting anyone (receipt, Merkle proof, anchors, witnessed checkpoint). It holds no
 * personal data: public entries carry salted commitments only, and the accountable person is reachable
 * only through Concordium's lawful-disclosure process (court order plus 2 of 3 privacy guardians).
 */
export const RETENTION_MONTHS = 6; // Art. 26(6) and Art. 19: at least six months

export interface EvidencePack {
  v: 1;
  orderId: string;
  generatedAt: string;
  /** Keep until at least this date (Art. 26(6)); erase only after it. */
  retainUntil: string;
  framing: string;
  authorisation: {
    agent: string;
    owner: string;
    mandateHash: string;
    limits: { asset: string; perPayment: string; daily: string; hard: string; validUntil: string };
    credential?: { registry: string; holderKey: string };
    approvals: { requested: string[][]; results: { approved: unknown; method: unknown; textHash?: unknown }[] };
  };
  agentActivity: { seq: number; ts: string; type: string; summary: Record<string, unknown>; hash: string }[];
  refusals: { seq: number; stage: string; reasons: unknown }[];
  money?: { amount: string; asset: string; txHash: string; merchant: unknown };
  /** Pay on delivery / metered (x402 upto on a lock): what was held, captured for what arrived or was used, and released. */
  hold?: { held: string; lockId?: string; captured?: string; released?: string; captureTx?: string; metered?: boolean; used?: number };
  /** Negotiated (core/negotiation.ts): the merchant's first price, the agreed one, and every signed round. */
  negotiation?: { asked: string; agreed: string; rounds: { round: unknown; counter: unknown; ask?: unknown }[] };
  /** Bought by a sub-agent this many delegation links below the owner's agent (its slice reserved on chain). */
  delegated?: { depth: number; buyer: string };
  clearing?: Pick<ClearingRecord, "state" | "history" | "provisionalUntil" | "finality"> & { refundTx?: string };
  verification: {
    ledgerHead: string;
    ledgerIntact: boolean;
    anchors: { txHash: unknown; from: unknown; to: unknown }[];
    receipt?: { orderHash: string; txHash: string; merchantSignature: boolean; inclusionAnchorTx?: string };
    checkpoint?: string;
  };
  articles: { article: string; requirement: string; evidence: string }[];
  disclosure: string;
}

const REFUSAL_TYPES = new Set(["payment_rejected"]);

export function buildEvidencePack(
  ledger: AuditLedger,
  orderId: string,
  ctx: { mandate: SignedMandate; receiptProof?: ReceiptProof; clearing?: ClearingRecord; checkpoint?: string; now?: Date },
): EvidencePack {
  const now = ctx.now ?? new Date();
  const retain = new Date(now);
  retain.setUTCMonth(retain.getUTCMonth() + RETENTION_MONTHS);
  const m = ctx.mandate.mandate;
  const mine = ledger.all.filter((e) => e.orderId === orderId);
  // The model's tool calls that led to this order (its `buy` call names the order once paid).
  const actions = ledger.all.filter((e) => e.type === "agent_action" && e.data.orderId === orderId);
  const pub = (e: LedgerEntry) => ({ seq: e.seq, ts: e.ts, type: e.type, summary: e.data, hash: e.hash });
  const refusals = mine
    .filter((e) => REFUSAL_TYPES.has(e.type) || (e.type === "mandate_check" && e.data.decision === "deny") || (e.type === "counterparty_check" && e.data.ok === false))
    .map((e) => ({ seq: e.seq, stage: e.type, reasons: e.data.reasons ?? e.data.issues }));
  const settled = mine.find((e) => e.type === "payment_settled");
  const request = mine.find((e) => e.type === "request");
  const captured = mine.find((e) => e.type === "clearing" && e.data.event === "captured");
  const acked = mine.find((e) => e.type === "clearing" && e.data.event === "capture_acknowledged");
  const used = mine.filter((e) => e.type === "clearing" && e.data.event === "used").length;
  const hold: EvidencePack["hold"] = settled?.data.held === true
    ? {
        held: String(settled.data.amount),
        ...(settled.data.lockId ? { lockId: String(settled.data.lockId) } : {}),
        ...(captured ? { captured: String(captured.data.captured), ...(captured.data.captureTx ? { captureTx: String(captured.data.captureTx) } : {}) } : {}),
        ...(typeof acked?.data.released === "string" ? { released: acked.data.released } : {}),
        ...(request?.data.metered === true ? { metered: true, used } : {}),
      }
    : undefined;
  // Negotiation: the agreed entry names the first quote; the rounds before it were logged under that quote.
  const agreed = mine.find((e) => e.type === "negotiation" && typeof e.data.agreed === "string");
  const firstQuote = typeof agreed?.data.from === "string" ? agreed.data.from : undefined;
  const negotiation: EvidencePack["negotiation"] = agreed
    ? {
        asked: String(agreed.data.first),
        agreed: String(agreed.data.agreed),
        rounds: [...ledger.all.filter((e) => e.type === "negotiation" && e.orderId === firstQuote), agreed].map((e) => ({ round: e.data.round, counter: e.data.counter, ...(e.data.ask !== undefined ? { ask: e.data.ask } : {}) })),
      }
    : undefined;
  const delegated = typeof request?.data.delegated === "number" ? { depth: request.data.delegated, buyer: request.actor } : undefined;
  const consentReq = mine.filter((e) => e.type === "consent_requested").map((e) => (e.data.reasons as string[]) ?? []);
  const consentRes = mine.filter((e) => e.type === "consent_result").map((e) => ({ approved: e.data.approved, method: e.data.method, textHash: e.data.textHash }));
  const anchors = ledger.all.filter((e) => e.type === "anchor").map((e) => ({ txHash: e.data.txHash, from: e.data.from, to: e.data.to }));
  const r = ctx.receiptProof?.receipt;
  const verify = ledger.verify();
  return {
    v: 1,
    orderId,
    generatedAt: now.toISOString(),
    retainUntil: retain.toISOString(),
    framing: "Voluntary evidence pack built to the EU AI Act's high-risk logging (Art. 12) and human-oversight (Art. 14, 26) standard. Not a claim that the system is high-risk.",
    authorisation: {
      agent: m.agent,
      owner: m.owner,
      mandateHash: mandateHash(m),
      limits: { asset: m.asset, perPayment: m.perPaymentLimit, daily: m.dailyLimit, hard: m.hardLimit, validUntil: m.validUntil },
      ...(m.credential ? { credential: m.credential } : {}),
      approvals: { requested: consentReq, results: consentRes },
    },
    agentActivity: [...actions, ...mine].sort((a, b) => a.seq - b.seq).filter((e, i, arr) => i === 0 || arr[i - 1].seq !== e.seq).map(pub),
    refusals,
    ...(settled ? { money: { amount: String(settled.data.amount), asset: String(settled.data.asset), txHash: String(settled.data.txHash), merchant: settled.data.merchant } } : {}),
    ...(hold ? { hold } : {}),
    ...(negotiation ? { negotiation } : {}),
    ...(delegated ? { delegated } : {}),
    ...(ctx.clearing
      ? { clearing: { state: ctx.clearing.state, history: ctx.clearing.history, provisionalUntil: ctx.clearing.provisionalUntil, finality: ctx.clearing.finality, refundTx: ctx.clearing.resolution?.resolution.refundTx } }
      : {}),
    verification: {
      ledgerHead: ledger.head,
      ledgerIntact: verify.ok,
      anchors,
      ...(r ? { receipt: { orderHash: r.orderHash, txHash: r.txHash, merchantSignature: !!r.merchantSignature, inclusionAnchorTx: ctx.receiptProof?.anchor.txHash } } : {}),
      ...(ctx.checkpoint ? { checkpoint: ctx.checkpoint } : {}),
    },
    articles: [
      { article: "12(1)", requirement: "Automatic recording of events over the system's lifetime", evidence: `Hash-chained ledger, ${ledger.all.length} entries, head ${ledger.head.slice(0, 16)}, ${verify.ok ? "intact" : "BROKEN"}; ${anchors.length} on-chain anchors` },
      { article: "12(2)(a)", requirement: "Events relevant to identifying risk situations", evidence: `${refusals.length} refusals with reasons; ${consentReq.length} out-of-mandate requests sent to the owner` },
      { article: "12(2)(b)-(c)", requirement: "Post-market monitoring and the deployer's monitoring", evidence: "Every tool call and decision with its reason; witnessed merchant checkpoints; receipts verifiable by anyone" },
      { article: "14(4)(a),(c)", requirement: "Understand, monitor and interpret the system", evidence: "Each decision names the check that drove it (mandate, merchant, proof, price, log)" },
      { article: "14(4)(d)", requirement: "Decide not to use, override or reverse the output", evidence: `Owner approvals: ${consentRes.map((c) => (c.approved ? "approved" : "declined")).join(", ") || "none needed"}; refunds and arbiter rulings in clearing` },
      { article: "14(4)(e)", requirement: "Interrupt through a 'stop' button to a safe state", evidence: m.credential ? `Revoking CIS-4 credential ${m.credential.holderKey.slice(0, 16)} in registry <${m.credential.registry}> stops every payment from the next block` : "Badge revocation (CIS-8004 revoke)" },
      { article: "26(6), 19", requirement: "Keep logs at least six months", evidence: `Retain until ${retain.toISOString().slice(0, 10)}; erasure (forget) only after that` },
    ],
    disclosure: "No personal data here: public entries hold salted commitments only. The owner and merchant are identified by their identity providers and revealed only under Concordium's lawful-disclosure process (court order plus 2 of 3 privacy guardians).",
  };
}

/** A readable page for the same pack. */
export function evidenceMarkdown(p: EvidencePack, decimals = 6): string {
  const a = p.authorisation;
  return [
    `# Evidence pack: order ${p.orderId}`,
    "",
    `Generated ${p.generatedAt}; keep until ${p.retainUntil.slice(0, 10)}. ${p.framing}`,
    "",
    "## Who authorised it",
    `- Agent ${a.agent}, owner ${a.owner}, mandate ${a.mandateHash.slice(0, 16)}`,
    `- Limits: ${formatAmount(a.limits.perPayment, decimals, a.limits.asset)} per payment, ${formatAmount(a.limits.daily, decimals, a.limits.asset)} per day, never above ${formatAmount(a.limits.hard, decimals, a.limits.asset)}; valid until ${a.limits.validUntil}`,
    a.credential ? `- Credential: holder ${a.credential.holderKey.slice(0, 16)} in registry <${a.credential.registry}>` : "- Credential: none",
    `- Owner approvals: ${a.approvals.results.map((r) => `${r.approved ? "approved" : "declined"} (${r.method})`).join(", ") || "none needed"}`,
    "",
    "## What moved",
    p.money
      ? p.hold
        ? `- ${formatAmount(p.hold.held, decimals, p.money.asset)} held in lock ${p.hold.lockId ?? "?"} (tx ${p.money.txHash})${p.hold.captured !== undefined ? `; ${formatAmount(p.hold.captured, decimals, p.money.asset)} captured${p.hold.metered ? ` for ${p.hold.used} units used` : " for what arrived"}${p.hold.captureTx ? ` (tx ${p.hold.captureTx})` : ""}${p.hold.released ? `, ${formatAmount(p.hold.released, decimals, p.money.asset)} released back` : ""}` : "; not captured yet"}`
        : `- ${formatAmount(p.money.amount, decimals, p.money.asset)} in tx ${p.money.txHash}`
      : "- Nothing: the payment was refused",
    p.negotiation ? `- Negotiated: ${formatAmount(p.negotiation.asked, decimals, a.limits.asset)} asked, ${formatAmount(p.negotiation.agreed, decimals, a.limits.asset)} agreed in ${p.negotiation.rounds.length} signed round(s)` : null,
    p.delegated ? `- Bought by sub-agent ${p.delegated.buyer}, ${p.delegated.depth} delegation link(s) below the owner's agent (its slice reserved on chain)` : null,
    p.clearing ? `- Clearing: ${p.clearing.history.map((h) => h.state).join(" -> ")} (${p.clearing.finality ?? "provisional"} until ${p.clearing.provisionalUntil})${p.clearing.refundTx ? `; refund tx ${p.clearing.refundTx}` : ""}` : null,
    "",
    "## Refusals",
    ...(p.refusals.length ? p.refusals.map((r) => `- #${r.seq} ${r.stage}: ${JSON.stringify(r.reasons)}`) : ["- none"]),
    "",
    "## EU AI Act mapping (voluntary)",
    "",
    "| Article | Requirement | Evidence |",
    "|---|---|---|",
    ...p.articles.map((x) => `| ${x.article} | ${x.requirement} | ${x.evidence} |`),
    "",
    "## Check it yourself",
    `- Ledger head ${p.verification.ledgerHead.slice(0, 16)} (${p.verification.ledgerIntact ? "intact" : "BROKEN"}); anchors: ${p.verification.anchors.map((x) => String(x.txHash).slice(0, 16)).join(", ") || "none yet"}`,
    p.verification.receipt ? `- Receipt for order hash ${p.verification.receipt.orderHash.slice(0, 16)}, payment ${p.verification.receipt.txHash.slice(0, 16)}, Merkle proof to anchor ${String(p.verification.receipt.inclusionAnchorTx).slice(0, 16)}` : null,
    p.verification.checkpoint ? "- Merchant checkpoint (C2SP, witnessed):\n\n```\n" + p.verification.checkpoint + "```" : null,
    "",
    p.disclosure,
    "",
    `Pack hash: ${hashOf(p)}`,
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");
}
