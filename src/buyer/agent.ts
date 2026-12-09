import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { hashOf, randomHex } from "../core/canonical.js";
import { orderMemo } from "../core/memo.js";
import { Mutex, withTimeout } from "../core/lock.js";
import { checkBadgeProof, decodeHeader, encodeHeader, proveBadge } from "../core/challenge.js";
import { checkMerchantListing, checkPrices, type SignedDirectory } from "../core/directory.js";
import { checkSignedMandate, evaluateMandate, type Mandate, type MandateEvaluation, mandateHash, type PaymentIntent, type SignedMandate, signSpend, utcDay } from "../core/mandate.js";
import { checkDelegationChain, delegationAnchorBytes, delegationHash, effectiveMandate, evaluateChain, signDelegation, wideningIssues, type ChainCheck, type Delegation, type SignedDelegation } from "../core/delegation.js";
import { checkTrackRecord } from "../core/trackrecord.js";
import { ap2Currency, closePayment, toMinor } from "../core/ap2.js";
import { checkBond, type LockBook } from "../core/bond.js";
import { captureAmount, checkHold, HOLD_SCHEME, holdExtraIssues } from "../core/hold.js";
import { SETTLEMENT_UNKNOWN } from "../core/settlement.js";
import { agentCounter, MAX_ROUNDS, signCounter } from "../core/negotiation.js";
import type { AuditLedger, LedgerEntry } from "../core/ledger.js";
import { H, type DigitalDelivery, type MandateHeader, type Order, type Receipt, type ReceiptProof, type SignetOffer } from "../core/protocol.js";
import { receiptBody } from "../core/receipt.js";
import { verifySigned } from "../core/signing.js";
import { checkSpendProof, type SpendChainReader, type SpendFrom, type SpendProof } from "../core/spendproof.js";
import { mergeSignatureHeaders, signRequest, TAP_PAYER_TAG } from "../core/httpsig.js";
import { checkLogView, type LogPublisher, type LogView, type WitnessResponse } from "../core/witness.js";
import type { AnchorSink } from "../core/anchor.js";
import { controllersFromTxt, OFFER_RECEIPT, verifyArtifact, type OfferPayload, type ReceiptPayload } from "../core/offerreceipt.js";
import { complaintHash, deliveryShortfall, type ClearingRecord, type Complaint } from "../core/clearing.js";
import { parseCheckpointBody, parseNote } from "../core/tlog.js";
import { checkMandateCredential, holderPublicKey, proveHolder, type CredentialRegistryReader } from "../core/credential.js";
import { checkAgeRequest, checkCompanyProof, type CompanyProof, type CompanyVerdict } from "../core/proofs.js";
import { checkExternalBinding, externalPublicKey, externalVerdict, isExternalAgentId, keyOf, signExternal, type ExternalKeyReader } from "../core/external-agent.js";
import type {
  AccountProver,
  AccountVerifier,
  AgentRegistry,
  AttributeProof,
  AttributeProver,
  BadgeVerdict,
  ConsentProvider,
  ConsentResult,
  DomainVerifier,
  PaymentRail,
  PresentationChecker,
} from "../core/types.js";

export interface BuyerConfig {
  badge: string;
  /** The owner-signed mandate. Its hash must be the badge's published `signet.mandate` value. */
  mandate: SignedMandate;
  /** Signs challenges with the account the registry binds to this badge. */
  prover: AccountProver;
  attributes?: AttributeProver;
  rail: PaymentRail;
  registry: AgentRegistry;
  verifier: AccountVerifier;
  consent: ConsentProvider;
  ledger: AuditLedger;
  /** Verified-merchant directory. The buyer only pays listed merchants, at listed prices. */
  directory: {
    listings: SignedDirectory;
    /** Account of the directory operator this agent trusts. */
    operator: string;
    domains: DomainVerifier;
    /** Mock and local development only. */
    allowLoopbackEndpoints?: boolean;
  };
  /**
   * Concordium verifiable presentations. With it, the agent checks each merchant's company proof
   * (legalName and legalCountry from a business identity provider) and records the legal name.
   * `requireCompanyProof`: a merchant counts as a business only with a valid company proof, not just
   * because its account came from a business IdP.
   */
  proofs?: { checker: PresentationChecker; businessIssuers: number[]; requireCompanyProof?: boolean };
  /**
   * The mandate's CIS-4 credential: `reader` lets the agent check its own status before shopping (a
   * revoked agent stops itself), `holderPrivateKey` signs each order (hex Ed25519 seed from keys/).
   */
  credential?: { reader?: CredentialRegistryReader; holderPrivateKey?: string };
  /**
   * External agent (mandate with `external`): `privateKey` is the agent's EVM key (hex, from keys/), which
   * signs each order; `reader` reads its CIS-8 binding, so a revoked or re-bound key stops the agent before
   * it shops. An agent without a badge (CAIP-10 `badge`) resolves its owner and mandate hash through it.
   */
  external?: { privateKey?: string; reader?: ExternalKeyReader };
  /**
   * This agent is a sub-agent: `mandate` is the OWNER's root mandate (for another agent) and `chain` the
   * signed delegation links down to this agent. It shops within the narrowed limits, signs with its own
   * holder key, and sends its ancestors' spend proofs so merchants count one budget (core/delegation.ts).
   */
  delegation?: { chain: SignedDelegation[]; ancestorSpendProofs: () => Promise<SpendProof[]> };
  /**
   * For mandates with `spendFrom`: chain reads used to keep only this account's transactions since the
   * mandate started when building the spend proof (candidates come from this agent's own ledger).
   */
  spendReader?: SpendChainReader;
  /**
   * Witnessed merchant logs: before paying, fetch the merchant's checkpoint, require a cosignature by one of
   * these witnesses (when `requireWitness`), and a consistency proof from the last checkpoint this agent
   * saw from that merchant. A rewritten history is refused as log_split_view.
   */
  logs?: { witnessVkeys: string[]; requireWitness?: boolean };
  /** Negotiate with merchants that take counter-offers: open at openingBps (e.g. 8500 = 85%) of their offer. */
  negotiate?: { openingBps: number };
  /** Sends RegisterData from this agent's own account: delegation anchors (core/delegation.ts). */
  anchor?: AnchorSink;
  /**
   * Merchant track records: before buying, read the merchant's signed record (pinned to its witnessed log)
   * and keep it with the order; with `require`, a merchant without a valid record is refused.
   */
  trackRecords?: { require?: boolean };
  /**
   * AP2 interop: today's open payment mandate (issued by the owner's CIS-4 registry key, see core/ap2.ts).
   * For each payment within the limits the agent closes it with its holder key (this payee, this amount,
   * this order) and sends it beside Signet's own proofs; payments the owner approved carry that approval.
   */
  ap2?: { openPayment: () => string | undefined; decimals?: number };
  /** Reads locks from chain, to check a bonded merchant's refund bond for each order (core/bond.ts). */
  locks?: Pick<LockBook, "info"> & Partial<Pick<LockBook, "send">>;
  /**
   * Pay on delivery on an EVM chain (core/escrow.ts): checks the escrow hold is exactly the one paid into,
   * and has the arbiter's operator capture what arrived (signed by this agent) and void the rest.
   */
  escrow?: {
    check(hash: string, expected: { payTo: string; token: string; amount: bigint; operator?: string; orderHash: string; until: number }): Promise<string[]>;
    capture(hash: string, amount: bigint, orderHash: string): Promise<{ captureTx?: string; voidTx?: string }>;
  };
  /** This agent's own log: C2SP checkpoints of its ledger, cosigned by a witness after each payment. */
  log?: { publisher: LogPublisher; witness?: (body: string) => Promise<WitnessResponse>; anchor?: AnchorSink };
  /** Refuse merchants whose 402 has no x402 offer signed by a key their domain authorises. */
  requireSignedOffers?: boolean;
  /** Where this agent's HTTP message signature key directory is published (Signature-Agent). */
  agentUrl?: string;
  /** How long to wait for the owner's answer before treating it as "no". Default 10 minutes. */
  approvalTimeoutMs?: number;
  fetch?: typeof fetch;
}

export type DeliveryOutcome = {
  status: "delivered" | "refunded" | "disputed" | "complaint_not_approved" | "complaint_refused" | "no_delivery_note" | "unknown_order" | "paid_on_delivery" | "capture_failed";
  /** Pay on delivery: what was captured from the hold for the merchant, and what went back to us. */
  capture?: { captured: string; released?: string; captureTx?: string; lockId: string };
  failed: string[];
  /** For a bonded promise: whether the merchant's refund bond for this order is really there. */
  bond?: { ok: boolean; issues: string[]; lockId?: string };
  refund?: string;
  reasons?: string[];
  record?: ClearingRecord;
};

export type PurchaseOutcome =
  | { status: "paid"; receipt: Receipt; evaluation: MandateEvaluation; consent?: ConsentResult; content?: unknown }
  | { status: "denied"; stage: "merchant" | "mandate" | "consent" | "seller"; reasons: string[]; evaluation?: MandateEvaluation };

/**
 * Buyer-side Signet: wraps any agent's purchases so that it only pays verified counterparties,
 * stays inside its owner's mandate (asking the owner when it would not), proves its own badge,
 * and leaves a hash-chained record of every step.
 */
export class SignetBuyer {
  private readonly f: typeof fetch;
  constructor(private readonly cfg: BuyerConfig) {
    this.f = cfg.fetch ?? fetch;
  }

  get mandateHash() {
    return mandateHash(this.cfg.mandate.mandate);
  }

  private effective?: Mandate;
  /** The authority this agent holds: the owner's mandate, narrowed by its delegation chain if it is a sub-agent. */
  private get mandate(): Mandate {
    const d = this.cfg.delegation;
    if (!d) return this.cfg.mandate.mandate;
    return (this.effective ??= effectiveMandate(this.cfg.mandate.mandate, d.chain.map((x) => x.delegation)));
  }

  /** What this agent may spend (its own authority: narrowed if it is a sub-agent) and what it has used. */
  authority(): { mandate: Mandate; spentToday: bigint; reservedToday: bigint; paymentsLastHour: number; delegated: number } {
    return { mandate: this.mandate, spentToday: this.spentToday(), reservedToday: this.reservedToday(), paymentsLastHour: this.paymentsLastHour(), delegated: this.cfg.delegation?.chain.length ?? 0 };
  }

  /** Today's spending and last hour's payments of each ancestor account, from their spend proofs (fail closed). */
  private async ancestorTotals(chain: ChainCheck): Promise<{ totals: { spentToday: bigint; paymentsLastHour?: number; recent?: { amount: bigint; time: number }[] }[] } | { issues: string[] }> {
    const proofs = await this.cfg.delegation!.ancestorSpendProofs();
    const ancestors = chain.accounts.slice(0, -1);
    if (!this.cfg.spendReader || proofs.length !== ancestors.length) return { issues: ["spend_proof_unverifiable"] };
    const internal = chain.accounts.map((a) => a.account);
    const totals = [];
    for (const [i, a] of ancestors.entries()) {
      const r = await checkSpendProof(proofs[i], { account: a.account, from: a.spendFrom!, asset: this.mandate.asset, internal }, this.cfg.spendReader);
      if (r.issues.length) return { issues: r.issues.map((x) => `${x}:${a.badge}`) };
      totals.push({ spentToday: r.spentToday ?? 0n, paymentsLastHour: r.paymentsLastHour, recent: r.recent });
    }
    return { totals };
  }

  /**
   * Hands a sub-agent a slice of this agent's authority: a delegation link signed by this agent's account,
   * chained to the owner's mandate (or to this agent's own last link), never wider than what this agent
   * holds (merchants refuse a link that widens). The sub-agent supplies its badge, holder key and spendFrom.
   */
  async delegate(sub: Omit<Delegation, "v" | "parent" | "delegator">): Promise<{ chain: SignedDelegation[]; issues: string[]; anchorTx?: string }> {
    const own = this.cfg.delegation?.chain ?? [];
    const parent = own.length ? delegationHash(own.at(-1)!.delegation) : mandateHash(this.cfg.mandate.mandate);
    const d: Delegation = { v: 1, parent, delegator: this.cfg.badge, ...sub };
    const issues = wideningIssues(this.mandate, d);
    if (issues.length) return { chain: own, issues };
    // Reservation: the slice must still fit what we have left today, and it is set aside on chain by our own
    // account (merchants find it in our nonce-complete spend proof and refuse links that are not anchored).
    if (this.spentToday() + this.reservedToday() + BigInt(d.dailyLimit) > BigInt(this.mandate.dailyLimit)) return { chain: own, issues: ["delegation_exceeds_budget_left"] };
    if (!this.cfg.anchor) return { chain: own, issues: ["delegation_not_anchored"] };
    const signed = await signDelegation(d, this.cfg.prover);
    let anchorTx: string;
    try {
      anchorTx = (await this.cfg.anchor.register(delegationAnchorBytes(d))).txHash;
    } catch (e) {
      return { chain: own, issues: [`delegation_not_anchored:${String((e as Error).message).slice(0, 60)}`] };
    }
    this.cfg.ledger.append({ type: "delegation", actor: this.cfg.badge, data: { txHash: anchorTx, delegation: delegationHash(d), delegate: d.delegate, daily: d.dailyLimit, until: d.validUntil } });
    return { chain: [...own, signed], issues: [], anchorTx };
  }

  /**
   * What the owner's rules would say about a purchase right now, without shopping: nothing is reserved,
   * written to the ledger or sent. The owner page's "What would Moss do?" uses it; the real purchase
   * still checks everything again (the shop's badge, the signed price, the chain).
   */
  whatIf(intent: { merchant: PaymentIntent["merchant"]; amount: bigint; categories: string[]; description: string }): MandateEvaluation {
    return evaluateMandate(this.mandate, { ...intent, asset: this.mandate.asset }, this.spentToday() + this.reservedToday(), new Date(), { paymentsLastHour: this.paymentsLastHour(), recent: this.recentPayments(), spentTotal: this.spentTotal() });
  }

  /** This agent's own spend proof, for sub-agents it delegates to (they send it with their payments). */
  async ownSpendProof(): Promise<SpendProof | undefined> {
    return this.mandate.spendFrom ? this.spendProof(this.mandate.spendFrom) : undefined;
  }

  /** Settled spending today, plus the daily slices this agent has reserved for its sub-agents (core/delegation.ts). */
  spentToday(): bigint {
    return this.cfg.ledger.spentToday(this.cfg.badge, this.mandate.asset) + this.reservedForSubAgents();
  }

  /** Daily slices of this agent's own delegation anchors still active today (as merchants count them). */
  reservedForSubAgents(now = new Date()): bigint {
    const today = utcDay(now);
    let t = 0n;
    for (const e of this.cfg.ledger.all) {
      if (e.type !== "delegation" || e.actor !== this.cfg.badge) continue;
      const until = typeof e.data.until === "string" ? utcDay(new Date(e.data.until)) : "";
      if (utcDay(new Date(e.ts)) <= today && today <= until && typeof e.data.daily === "string") t += BigInt(e.data.daily);
    }
    return t;
  }

  /** Our outgoing payments of the last 24 hours (settled, plus holds counted as now): split-purchase detection. */
  recentPayments(now = Date.now(), except?: string): { amount: bigint; time: number }[] {
    const since = now - 86_400_000;
    const settled = this.cfg.ledger.all
      .filter((e) => e.type === "payment_settled" && e.actor === this.cfg.badge && e.data.direction !== "in" && e.data.asset === this.mandate.asset && Date.parse(e.ts) > since)
      .map((e) => ({ amount: BigInt(String(e.data.amount)), time: Date.parse(e.ts) }));
    const held = [...this.reservations].filter(([id, r]) => id !== except && r.asset === this.mandate.asset).map(([, r]) => ({ amount: r.amount, time: now }));
    return [...settled, ...held];
  }

  /** Our settled outgoing payments in the last hour, plus purchases holding a reservation (velocity limit). */
  paymentsLastHour(now = Date.now()): number {
    const since = now - 3_600_000;
    const settled = this.cfg.ledger.all.filter((e) => e.type === "payment_settled" && e.actor === this.cfg.badge && e.data.direction !== "in" && Date.parse(e.ts) > since).length;
    return settled + this.reservations.size;
  }

  /**
   * Spend reservations. When the mandate allows a purchase (or sends it to the owner), its amount is
   * held against the daily limit until it settles (converted into a ledger entry) or is refused,
   * declined or times out (released). Purchases run in parallel; one waiting for the owner does not
   * block others, but its amount counts while it waits. If the outcome of a pay request is unknown
   * (network error), the hold is kept for the rest of the UTC day: the payment may have gone through.
   */
  private readonly reservations = new Map<string, { amount: bigint; asset: string; day: string }>();
  /** Held only while reading spend and placing a reservation (no I/O inside). */
  private readonly reserveLock = new Mutex();
  /**
   * Held from signing the spend statement until the payment is settled or refused, so payments settle
   * one at a time and each statement includes every payment that settled before it. Never held while
   * waiting for the owner.
   */
  private readonly payLock = new Mutex();

  /**
   * Paid out under this mandate since it was signed, plus every hold in progress: the total limit's count. Orders
   * are this mandate's when its check named them (a re-signed mandate starts again from zero, as its spend proof
   * does on chain). Merchants count the same from chain, so this is the agent refusing early, not the only check.
   */
  spentTotal(opts: { settledOnly?: boolean } = {}): bigint {
    const mine = new Set(this.cfg.ledger.all.filter((e) => e.type === "mandate_check" && e.actor === this.cfg.badge && e.orderId && e.data?.mandate === this.mandateHash).map((e) => e.orderId!));
    const paid = this.cfg.ledger.all
      .filter((e) => e.type === "payment_settled" && e.actor === this.cfg.badge && e.orderId && mine.has(e.orderId) && e.data?.direction !== "in" && e.data?.asset === this.mandate.asset)
      .reduce((t, e) => t + BigInt(String(e.data.amount)), 0n);
    let held = 0n;
    if (!opts.settledOnly) for (const r of this.reservations.values()) if (r.asset === this.mandate.asset) held += r.amount;
    return paid + held;
  }

  /** Amount held for purchases in progress today (excluding `except`). */
  reservedToday(except?: string): bigint {
    const day = utcDay();
    let sum = 0n;
    for (const [id, r] of this.reservations) if (id !== except && r.day === day && r.asset === this.mandate.asset) sum += r.amount;
    return sum;
  }

  /** `via`: the connected app that asked for this purchase (owner page "Connect an app"), kept in the agent's log. */
  async purchase(merchantUrl: string, items: { sku: string; qty: number }[], opts: { via?: string } = {}): Promise<PurchaseOutcome> {
    const hold: Hold = { keep: false };
    try {
      return await this.purchaseNow(merchantUrl, items, hold, opts);
    } finally {
      if (hold.id && !hold.keep) this.reservations.delete(hold.id);
    }
  }

  /**
   * Every transaction our account sent since the mandate's `spendFrom`: our payments and our log anchors,
   * from our own ledger, filtered by chain when a reader is configured. The merchant recounts against the
   * account's nonce, so a missing transaction makes it refuse (spend_proof_incomplete).
   */
  private async spendProof(from: SpendFrom): Promise<SpendProof> {
    const account = this.cfg.prover.account;
    const seen = new Set<string>();
    const txs: string[] = [];
    // Other agents paying from this same account: their transactions count too (only with chain reads, which
    // keep just the ones this account sent; their actors are not ours, so the actor rule below is waived).
    const shared = this.cfg.spendReader ? this.payerLedgers.flatMap((l) => l.all.map((e) => ({ e, own: false }))) : [];
    for (const { e, own } of [...this.cfg.ledger.all.map((e) => ({ e, own: true })), ...shared]) {
      const mine = (actor: string) => !own || actor === this.cfg.badge;
      // Our payments, our log anchors, and approval-request anchors when our own account paid for them
      // (the chain check below keeps only transactions this account actually sent).
      // A strong approval anchors two requests: the owner's and the verified person's.
      const hs = e.type === "consent_result" ? [e.data.requestAnchorTx, e.data.personRequestAnchorTx] : [e.type === "clearing" ? e.data.captureTx : e.data.txHash];
      const ours =
        mine(e.actor) &&
        ((e.type === "payment_settled" && e.data.direction !== "in") ||
          e.type === "payment_unknown" ||
          (e.type === "clearing" && e.data.event === "captured") ||
          e.type === "anchor" ||
          e.type === "delegation" ||
          e.type === "consent_result");
      if (!ours) continue;
      for (const h of hs) {
        if (typeof h !== "string" || seen.has(h)) continue;
        seen.add(h);
        if (this.cfg.spendReader) {
          const tx = await this.cfg.spendReader.accountTx(h).catch(() => undefined);
          if (!tx || tx.sender !== account || tx.blockHeight <= BigInt(from.height)) continue;
        }
        txs.push(h);
      }
    }
    return { v: 1, account, txs };
  }

  private readonly payerLedgers: { all: readonly LedgerEntry[] }[] = [];

  /**
   * Another Signet agent pays from this agent's account (the owner's external agent names it in CIS-8): its
   * ledger's transactions from this account go into this agent's spend proof, which merchants require to
   * list everything the account sent since the mandate's spendFrom.
   */
  sharePayerWith(ledger: { all: readonly LedgerEntry[] }) {
    if (ledger !== this.cfg.ledger && !this.payerLedgers.includes(ledger)) this.payerLedgers.push(ledger);
  }

  private readonly logViews = new Map<string, LogView>();
  private logChain: Promise<unknown> = Promise.resolve();

  /** Publishes a witnessed checkpoint of this agent's ledger (serialized; never blocks or fails a purchase). */
  publishLog(): Promise<unknown> {
    const l = this.cfg.log;
    if (!l) return Promise.resolve();
    this.logChain = this.logChain.then(() => l.publisher.publish(l.witness, l.anchor)).catch(() => undefined);
    return this.logChain;
  }
  private readonly paidOrders = new Map<string, { merchantUrl: string; order: Order; orderHash: string; merchantBadge: string; merchantAccounts: (string | undefined)[]; payTo: string }>();

  /**
   * Clearing: reads the merchant's signed delivery note and checks it line by line against what was
   * ordered. A shortfall becomes a complaint the owner approves (in their wallet), asking a refund of
   * exactly the price of what is missing. Returns the clearing record as the merchant now holds it.
   */
  /**
   * After a restart: rebuilds a paid order from this agent's own ledger (the order kept privately with its
   * request, where to settle it with its delivery entry). Fails closed: the order must still hash to the
   * hash the agent paid against, and an erased private record means the order is not recoverable.
   */
  /**
   * A payment whose settlement outcome was unknown (core/settlement.ts), completed once the chain decides: asks
   * the merchant to reconcile against the transaction, checks the receipt as at payment (merchant's signature,
   * this order, our account, the amount and payee we signed, that transaction), and records it, so the order
   * clears like any other. Anything else is refused and nothing is recorded.
   */
  async reconcile(merchantUrl: string, orderId: string, txHash: string): Promise<{ status: "paid"; receipt: Receipt } | { status: "not_reconciled"; reasons: string[] }> {
    const { ledger, badge } = this.cfg;
    const no = (...reasons: string[]) => ({ status: "not_reconciled" as const, reasons });
    const request = ledger.all.find((e) => e.orderId === orderId && e.type === "request" && e.actor === badge);
    const order = request ? (ledger.privateRecord(request.seq)?.record as Order | undefined) : undefined;
    const signed = [...ledger.all].reverse().find((e) => e.orderId === orderId && e.type === "payment_signed" && e.actor === badge);
    if (!order || !signed) return no("order_unknown");
    if (ledger.all.some((e) => e.orderId === orderId && e.type === "payment_settled" && e.actor === badge)) return no("already_settled");
    const r = await this.f(new URL(`/orders/${encodeURIComponent(orderId)}/reconcile`, merchantUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txHash }) }).catch(() => undefined);
    const body = (await r?.json().catch(() => undefined)) as (Receipt & { reasons?: string[] }) | undefined;
    if (!r?.ok || !body) return no(...(body?.reasons ?? ["merchant_unreachable"]));
    const receipt = body as Receipt;
    const merchant = await this.cfg.registry.check(order.merchant).catch(() => undefined);
    const issues: string[] = [];
    if (!merchant || !(await verifySigned(this.cfg.verifier, receipt.merchantSignature, "signet-receipt", receiptBody(receipt), [merchant.owner, merchant.agentWallet]))) issues.push("bad_merchant_signature");
    if (receipt.orderId !== orderId || receipt.orderHash !== hashOf(order) || receipt.merchant !== order.merchant) issues.push("order_mismatch");
    if (receipt.txHash !== txHash) issues.push("tx_mismatch");
    if (receipt.buyer !== badge || receipt.payer !== this.cfg.prover.account) issues.push("buyer_mismatch");
    if (receipt.paid !== signed.data.amount || receipt.asset !== signed.data.asset || receipt.payTo !== signed.data.payTo) issues.push("terms_mismatch");
    if (issues.length) return no(...issues);
    ledger.append({ type: "payment_settled", actor: badge, orderId, data: { amount: receipt.paid, asset: receipt.asset, txHash, network: receipt.network, merchant: order.merchant, reconciled: true } });
    ledger.append({ type: "delivery", actor: badge, orderId, data: { receiptHash: hashOf(receipt), receiptOk: true, receiptIssues: [], settle: { merchantUrl, merchantBadge: order.merchant, merchantAccounts: [merchant!.owner, merchant!.agentWallet], payTo: receipt.payTo } }, privateRecord: receipt });
    this.reservations.delete(orderId);
    return { status: "paid", receipt };
  }

  private recoverPaidOrder(orderId: string) {
    const entries = this.cfg.ledger.all;
    const paid = entries.find((e) => e.orderId === orderId && e.type === "payment_settled" && e.actor === this.cfg.badge);
    const delivery = entries.find((e) => e.orderId === orderId && e.type === "delivery" && e.actor === this.cfg.badge);
    const request = entries.find((e) => e.orderId === orderId && e.type === "request" && e.actor === this.cfg.badge);
    const settle = delivery?.data.settle as { merchantUrl?: unknown; merchantBadge?: unknown; merchantAccounts?: unknown; payTo?: unknown } | undefined;
    const order = request ? (this.cfg.ledger.privateRecord(request.seq)?.record as Order | undefined) : undefined;
    const receipt = delivery ? (this.cfg.ledger.privateRecord(delivery.seq)?.record as { orderHash?: string } | undefined) : undefined;
    if (!paid || !settle || !order || typeof settle.merchantUrl !== "string" || typeof settle.merchantBadge !== "string" || typeof settle.payTo !== "string" || !Array.isArray(settle.merchantAccounts)) return undefined;
    const orderHash = hashOf(order);
    if (receipt?.orderHash !== orderHash) return undefined;
    const o = { merchantUrl: settle.merchantUrl, order, orderHash, merchantBadge: settle.merchantBadge, merchantAccounts: settle.merchantAccounts as (string | undefined)[], payTo: settle.payTo };
    this.paidOrders.set(orderId, o);
    return o;
  }

  async settleDelivery(orderId: string): Promise<DeliveryOutcome> {
    const o = this.paidOrders.get(orderId) ?? this.recoverPaidOrder(orderId);
    if (!o) return { status: "unknown_order", failed: [] };
    const { ledger, badge } = this.cfg;
    const rec = (await (await this.f(new URL(`/orders/${orderId}/clearing`, o.merchantUrl))).json()) as ClearingRecord;
    // A bonded promise (in the order hash) must be backed by a real lock: payable to us, by the arbiter only.
    let bond: DeliveryOutcome["bond"];
    if (o.order.promise?.bonded) {
      const issues =
        !this.cfg.locks || !o.order.promise.arbiter || !rec.bond
          ? [!rec.bond ? "bond_missing" : "bond_unverifiable"]
          : checkBond(await this.cfg.locks.info(rec.bond.lockId).catch(() => undefined), {
              merchant: o.payTo,
              payer: this.cfg.prover.account,
              arbiter: o.order.promise.arbiter,
              token: o.order.asset,
              amount: BigInt(o.order.total),
              until: new Date(Date.parse(o.order.promise.refundUntil) + o.order.promise.appealSeconds * 1000),
              orderHash: o.orderHash,
            });
      bond = { ok: issues.length === 0, issues, lockId: rec.bond?.lockId };
      ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "bond_checked", ok: bond.ok, issues, lockId: rec.bond?.lockId } });
    }
    const d = rec.delivery;
    if (!d || !(await verifySigned(this.cfg.verifier, d.merchantSignature, "signet-delivery", d.note, o.merchantAccounts))) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { state: "no_valid_delivery_note" } });
      return { ...(bond ? { bond } : {}), status: "no_delivery_note", failed: [], record: rec };
    }
    const { failed, refund } = deliveryShortfall(o.order, d.note);
    // Pay on delivery: no refund to ask for. Capture exactly the price of what the signed note says arrived.
    if (o.order.promise?.payOnDelivery) return this.capture(o, rec, failed, refund);
    if (failed.length === 0) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { state: "delivered_as_promised", note: hashOf(d.note) } });
      return { ...(bond ? { bond } : {}), status: "delivered", failed, record: rec };
    }
    const complaint: Complaint = { v: 1, orderId, orderHash: o.orderHash, failed, refund: refund.toString(), asset: o.order.asset, evidence: [hashOf(d.note)], filedAt: new Date().toISOString() };
    ledger.append({ type: "clearing", actor: badge, orderId, data: { state: "shortfall", failed, refund: refund.toString() } });
    const answer = await withTimeout(
      this.cfg.consent.request({
        orderId,
        orderHash: complaintHash(complaint),
        agent: badge,
        owner: this.mandate.owner,
        merchantBadge: o.merchantBadge,
        amount: refund,
        asset: o.order.asset,
        summary: failed.map((f) => { const [k, sku, n] = f.split(":"); return k === "missing" ? `${n} x ${sku} not delivered` : f; }).join(", "),
        reasons: ["delivery_shortfall"],
      }),
      this.cfg.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    );
    if (!answer?.approved) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { state: "complaint_not_approved" } });
      return { ...(bond ? { bond } : {}), status: "complaint_not_approved", failed, record: rec };
    }
    const r = await this.f(new URL(`/orders/${orderId}/complaint`, o.merchantUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ complaint, approval: answer }) });
    const after = (await r.json()) as ClearingRecord & { reasons?: string[] };
    ledger.append({ type: "clearing", actor: badge, orderId, data: { state: after.state ?? "complaint_refused", refundTx: after.resolution?.resolution.refundTx, reasons: after.reasons }, privateRecord: { complaint, approval: answer } });
    if (!r.ok) return { ...(bond ? { bond } : {}), status: "complaint_refused", failed, reasons: after.reasons };
    return { ...(bond ? { bond } : {}), status: after.state === "refunded" ? "refunded" : "disputed", failed, refund: refund.toString(), record: after };
  }

  private readonly sessions = new Map<string, string>();

  /**
   * Paid access: call a merchant route protected by `paywall(sku)` with an order this agent paid (one unit per
   * call). The URL must be on the merchant the order was paid to, so the secret never goes anywhere else.
   */
  async paidFetch(orderId: string, url: string, init: RequestInit = {}): Promise<Response | { ok: false; reasons: string[] }> {
    const o = this.paidOrders.get(orderId) ?? this.recoverPaidOrder(orderId);
    const secret = this.sessionOf(orderId);
    if (!o || !secret) return { ok: false, reasons: ["no_session"] };
    if (new URL(url).origin !== new URL(o.merchantUrl).origin) return { ok: false, reasons: ["url_not_merchant"] };
    return this.f(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [H.order]: orderId, [H.session]: secret } });
  }

  private sessionOf(orderId: string): string | undefined {
    const known = this.sessions.get(orderId);
    if (known) return known;
    const e = this.cfg.ledger.all.find((x) => x.orderId === orderId && x.type === "clearing" && x.actor === this.cfg.badge && x.data.event === "session_opened");
    const secret = e ? (this.cfg.ledger.privateRecord(e.seq)?.record as { sessionSecret?: string } | undefined)?.sessionSecret : undefined;
    if (secret) this.sessions.set(orderId, secret);
    return secret;
  }

  /**
   * Metered session (x402 `upto` on a lock): uses one unit of the order's cap and returns the content, which
   * must be signed by the merchant for this order and this call. Nothing is paid per call: the hold covers
   * the cap, and only the units used are captured when the session is closed.
   */
  async use(orderId: string): Promise<{ ok: true; n: number; content: unknown } | { ok: false; reasons: string[] }> {
    const o = this.paidOrders.get(orderId) ?? this.recoverPaidOrder(orderId);
    const secret = this.sessionOf(orderId);
    if (!o || !secret) return { ok: false, reasons: ["no_session"] };
    const r = await this.f(new URL(`/orders/${orderId}/use`, o.merchantUrl), { method: "POST", headers: { [H.session]: secret } }).catch(() => undefined);
    const body = (await r?.json().catch(() => undefined)) as (DigitalDelivery & { reasons?: string[] }) | undefined;
    if (!r?.ok || !body) return { ok: false, reasons: body?.reasons ?? ["merchant_unreachable"] };
    const n = body.n;
    const signed =
      body.orderId === orderId && body.orderHash === o.orderHash && typeof n === "number" &&
      (await verifySigned(this.cfg.verifier, body.signature, "signet-content", { orderId, orderHash: o.orderHash, n, contentHash: hashOf(body.content) }, o.merchantAccounts));
    this.cfg.ledger.append({ type: "clearing", actor: this.cfg.badge, orderId, data: { event: "used", n, contentHash: hashOf(body.content), ok: !!signed } });
    return signed ? { ok: true, n: n!, content: body.content } : { ok: false, reasons: ["content_bad_signature"] };
  }

  /** Closes a metered session: the merchant signs what was used, then we capture exactly that from the hold. */
  async closeSession(orderId: string): Promise<DeliveryOutcome> {
    const o = this.paidOrders.get(orderId) ?? this.recoverPaidOrder(orderId);
    const secret = this.sessionOf(orderId);
    if (!o || !secret) return { status: "unknown_order", failed: [] };
    await this.f(new URL(`/orders/${orderId}/close`, o.merchantUrl), { method: "POST", headers: { [H.session]: secret } }).catch(() => undefined);
    return this.settleDelivery(orderId);
  }

  /**
   * Pay on delivery: checks the lock is our hold for this order, sends the merchant the price of what was
   * delivered from it, and tells the merchant, which releases the rest back to us. Fail closed: a lock
   * that is not exactly our hold is not paid from.
   */
  private async capture(o: NonNullable<ReturnType<SignetBuyer["recoverPaidOrder"]>>, rec: ClearingRecord, failed: string[], shortfall: bigint): Promise<DeliveryOutcome> {
    const { ledger, badge } = this.cfg;
    const orderId = rec.orderId;
    const h = rec.hold;
    const p = o.order.promise!;
    if (h?.captured !== undefined) return { status: "paid_on_delivery", failed, capture: { captured: h.captured, captureTx: h.captureTx, lockId: h.lockId }, record: rec };
    const account = this.cfg.prover.account;
    if (p.operator) return this.captureEscrow(o, rec, failed, shortfall);
    const issues =
      !this.cfg.locks || !h || !p.arbiter
        ? [!h ? "hold_missing" : "hold_unverifiable"]
        : checkHold(await this.cfg.locks.info(h.lockId).catch(() => undefined), { payer: account, merchant: o.payTo, arbiter: p.arbiter, token: o.order.asset, amount: BigInt(o.order.total), until: Date.parse(p.deliverBy) + p.appealSeconds * 1000, orderHash: o.orderHash });
    if (issues.length) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_refused", issues } });
      return { status: "capture_failed", failed, reasons: issues, record: rec };
    }
    const amount = captureAmount(BigInt(o.order.total), shortfall);
    let captureTx: string | undefined;
    if (amount > 0n) {
      try {
        if (!this.cfg.locks?.send) throw new Error("no_lock_sender");
        captureTx = await this.cfg.locks.send(h!.lockId, account, o.payTo, amount, orderMemo(o.orderHash));
      } catch (e) {
        ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_failed", error: String((e as Error).message).slice(0, 120) } });
        return { status: "capture_failed", failed, reasons: ["capture_not_sent"], record: rec };
      }
    }
    // Logged before telling the merchant: the capture is our transaction, so our spend proof must list it.
    ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "captured", captured: amount.toString(), captureTx, failed, lockId: h!.lockId } });
    const r = await this.f(new URL(`/orders/${orderId}/capture`, o.merchantUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(captureTx ? { captureTx } : {}) }).catch(() => undefined);
    const after = (await r?.json().catch(() => undefined)) as (ClearingRecord & { reasons?: string[] }) | undefined;
    const released = after?.hold?.captured !== undefined ? (BigInt(o.order.total) - amount).toString() : undefined;
    ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_acknowledged", ok: !!r?.ok, released, reasons: after?.reasons } });
    return { status: "paid_on_delivery", failed, capture: { captured: amount.toString(), ...(released ? { released } : {}), ...(captureTx ? { captureTx } : {}), lockId: h!.lockId }, ...(r?.ok ? {} : { reasons: after?.reasons ?? ["merchant_unreachable"] }), record: after ?? rec };
  }

  /** Pay on delivery on EVM: the same steps, with the escrow's operator executing the capture this agent signs. */
  private async captureEscrow(o: NonNullable<ReturnType<SignetBuyer["recoverPaidOrder"]>>, rec: ClearingRecord, failed: string[], shortfall: bigint): Promise<DeliveryOutcome> {
    const { ledger, badge } = this.cfg;
    const orderId = rec.orderId;
    const h = rec.hold;
    const p = o.order.promise!;
    const issues = !this.cfg.escrow || !h
      ? [!h ? "hold_missing" : "hold_unverifiable"]
      : await this.cfg.escrow.check(h.lockId, { payTo: o.payTo, token: o.order.asset, amount: BigInt(o.order.total), operator: p.operator, orderHash: o.orderHash, until: Date.parse(p.deliverBy) + p.appealSeconds * 1000 });
    if (issues.length) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_refused", issues } });
      return { status: "capture_failed", failed, reasons: issues, record: rec };
    }
    const amount = captureAmount(BigInt(o.order.total), shortfall);
    let r: { captureTx?: string; voidTx?: string };
    try {
      r = await this.cfg.escrow!.capture(h!.lockId, amount, o.orderHash);
    } catch (e) {
      ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_failed", error: String((e as Error).message).slice(0, 120) } });
      return { status: "capture_failed", failed, reasons: ["capture_not_sent"], record: rec };
    }
    ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "captured", captured: amount.toString(), captureTx: r.captureTx, voidTx: r.voidTx, failed, lockId: h!.lockId } });
    const res = await this.f(new URL(`/orders/${orderId}/capture`, o.merchantUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r.captureTx ? { captureTx: r.captureTx } : {}) }).catch(() => undefined);
    const after = (await res?.json().catch(() => undefined)) as (ClearingRecord & { reasons?: string[] }) | undefined;
    const released = (BigInt(o.order.total) - amount).toString();
    ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "capture_acknowledged", ok: !!res?.ok, released, reasons: after?.reasons } });
    return { status: "paid_on_delivery", failed, capture: { captured: amount.toString(), released, ...(r.captureTx ? { captureTx: r.captureTx } : {}), lockId: h!.lockId }, ...(res?.ok ? {} : { reasons: after?.reasons ?? ["merchant_unreachable"] }), record: after ?? rec };
  }

  private async trackRecordOf(merchantUrl: string, merchant: { badge: string; owner?: string; agentWallet?: string }) {
    try {
      const r = await this.f(new URL("/.well-known/signet/track-record", merchantUrl));
      if (!r.ok) return { issues: ["track_record_unavailable"] };
      return await checkTrackRecord(await r.json(), { merchant: merchant.badge, accounts: [merchant.owner, merchant.agentWallet], seenLog: (() => { const v = this.logViews.get(merchant.badge); return v ? { size: v.size, rootHash: v.root } : undefined; })() }, this.cfg.verifier);
    } catch {
      return { issues: ["track_record_unavailable"] };
    }
  }

  private async checkMerchantLog(merchantUrl: string, badge: string): Promise<string[]> {
    const l = this.cfg.logs!;
    try {
      const res = await this.f(new URL("/.well-known/signet/checkpoint", merchantUrl));
      if (res.status === 404) return l.requireWitness ? ["log_unavailable"] : [];
      const note = await res.text();
      const size = parseCheckpointBody(parseNote(note).text).size;
      const prev = this.logViews.get(badge);
      let lines: string[] = [];
      if (prev && size >= prev.size) {
        const p = await this.f(new URL(`/.well-known/signet/consistency?old=${prev.size}&new=${size}`, merchantUrl));
        lines = (await p.text()).split("\n").filter(Boolean);
      }
      const r = checkLogView(note, prev, lines, l);
      if (r.issues.length === 0 && r.view) this.logViews.set(badge, r.view);
      return r.issues;
    } catch {
      return l.requireWitness ? ["log_unavailable"] : [];
    }
  }

  private async companyOf(merchantUrl: string, merchant: BadgeVerdict): Promise<CompanyVerdict> {
    const p = this.cfg.proofs!;
    return checkCompanyProof(await fetchCompanyProof(this.f, merchantUrl), { badge: merchant.badge, accounts: [merchant.owner, merchant.agentWallet], businessIssuers: p.businessIssuers }, p.checker);
  }

  private async purchaseNow(merchantUrl: string, items: { sku: string; qty: number }[], hold: Hold, opts: { via?: string } = {}): Promise<PurchaseOutcome> {
    const { badge, ledger } = this.cfg;
    const nonce = randomHex(16);

    // 0. Our own mandate must be signed by our badge's owner and match what the badge publishes, or we do not shop.
    // A sub-agent checks the owner's mandate against the ROOT agent's badge, then its own delegation chain.
    const root = this.cfg.mandate.mandate;
    const rootBadge = this.cfg.delegation ? root.agent : badge;
    const ext = root.external;
    const own = isExternalAgentId(rootBadge) ? await externalVerdict(rootBadge, ext && keyOf(ext), this.cfg.external?.reader) : await this.cfg.registry.check(rootBadge);
    // A badge that could not be read says so, rather than reading as "owner mismatch, not published" (still a refusal).
    const unreadable = own.issues.some((x) => x === "registry_read_failed" || x === "registry_unreachable");
    const mandateIssues = unreadable ? [...own.issues] : (await checkSignedMandate(this.cfg.mandate, { agent: rootBadge, owner: own.owner, publishedHash: own.mandateHash }, this.cfg.verifier)).issues;
    if (isExternalAgentId(rootBadge) && !own.verified) mandateIssues.push(...own.issues);
    // External agent: our EVM key must be the one the mandate names, still bound to the owner in CIS-8.
    if (mandateIssues.length === 0 && (ext || isExternalAgentId(rootBadge))) {
      if (this.cfg.delegation) mandateIssues.push("external_delegation_unsupported");
      mandateIssues.push(...(await checkExternalBinding(ext, root.owner, this.cfg.external?.reader)).issues);
      const key = this.cfg.external?.privateKey;
      if (!key) mandateIssues.push("external_private_key_missing");
      else if (ext && externalPublicKey(key, ext.keyType) !== ext.publicKey) mandateIssues.push("external_key_mismatch");
    }
    let chain: ChainCheck | undefined;
    if (mandateIssues.length === 0 && this.cfg.delegation) {
      chain = await checkDelegationChain(root, this.cfg.delegation.chain, { payer: badge, badges: (b) => this.cfg.registry.check(b), verifier: this.cfg.verifier });
      mandateIssues.push(...chain.issues);
    }
    // The owner's Stop: a revoked (or unreadable) credential means this agent does not shop at all.
    // It is always the root credential: Stop cuts off every sub-agent too.
    if (mandateIssues.length === 0 && this.mandate.credential) {
      mandateIssues.push(...(await checkMandateCredential(root, this.cfg.credential?.reader)));
      const key = this.cfg.credential?.holderPrivateKey;
      if (!key) mandateIssues.push("credential_holder_key_missing");
      else if (holderPublicKey(key) !== this.mandate.credential.holderKey) mandateIssues.push("credential_holder_key_mismatch");
    }
    if (mandateIssues.length) {
      ledger.append({ type: "mandate_check", actor: badge, data: { decision: "deny", reasons: mandateIssues, mandate: this.mandateHash } });
      return { status: "denied", stage: "mandate", reasons: mandateIssues };
    }

    // 1. Ask for an offer.
    const res = await this.f(new URL("/orders", merchantUrl), {
      method: "POST",
      headers: { "content-type": "application/json", [H.nonce]: nonce, [H.agent]: badge, ...(ext ? { [H.externalKey]: encodeHeader(keyOf(ext)) } : {}) },
      body: JSON.stringify({ items }),
    });
    if (res.status !== 402) return { status: "denied", stage: "seller", reasons: [`unexpected_status_${res.status}:${await res.text()}`] };
    let pr: PaymentRequired = decodePaymentRequiredHeader(res.headers.get(H.paymentRequired) ?? "");
    let offer = pr.extensions?.signet as SignetOffer | undefined;
    let req = pr.accepts[0];
    if (!offer || !req) return { status: "denied", stage: "seller", reasons: ["no_signet_offer"] };

    // The nonce the current offer's merchant proof must answer (a negotiated offer answers the counter's).
    let offerNonce = nonce;
    let listedTotal: string | undefined;
    // 1b. Negotiate (core/negotiation.ts), in code: signed counters, at most the merchant's rounds, never
    // above the first offer. The offer that comes back is checked below exactly like any other.
    const neg = this.cfg.negotiate;
    if (neg && offer.negotiable && !this.cfg.delegation && !ext) {
      const first = BigInt(offer.order.total);
      let ask = first;
      let last: bigint | undefined;
      for (let round = 1; round <= Math.min(offer.negotiable.maxRounds, MAX_ROUNDS); round++) {
        const total = agentCounter({ offer: first, openingBps: BigInt(neg.openingBps), round, lastCounter: last, ask });
        const sc = await signCounter({ v: 1, orderId: offer.order.id, orderHash: offer.orderHash, session: offer.session, total: total.toString(), round }, this.cfg.prover, randomHex(16));
        const r = await this.f(new URL(`/orders/${offer.order.id}/counter`, merchantUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sc) }).catch(() => undefined);
        if (r?.status === 402) {
          const next = decodePaymentRequiredHeader(r.headers.get(H.paymentRequired) ?? "");
          const o = next.extensions?.signet as SignetOffer | undefined;
          if (o && next.accepts[0] && BigInt(o.order.total) <= first) {
            ledger.append({ type: "negotiation", actor: badge, orderId: o.order.id, data: { round, counter: total.toString(), agreed: o.order.total, from: offer.order.id, first: first.toString() } });
            pr = next;
            offerNonce = sc.nonce;
            listedTotal = first.toString();
            offer = o;
            req = next.accepts[0];
          }
          break;
        }
        const body = (await r?.json().catch(() => undefined)) as { ask?: string } | undefined;
        if (r?.status !== 409 || typeof body?.ask !== "string" || !/^\d+$/.test(body.ask)) break;
        ledger.append({ type: "negotiation", actor: badge, orderId: offer.order.id, data: { round, counter: total.toString(), ask: body.ask } });
        last = total;
        ask = BigInt(body.ask);
      }
    }
    const orderId = offer.order.id;
    ledger.append({ type: "request", actor: badge, orderId, data: { merchant: offer.merchant.badge, total: offer.order.total, asset: offer.order.asset, categories: offer.order.categories, ...(this.cfg.delegation ? { delegated: this.cfg.delegation.chain.length } : {}), ...(offer.order.promise?.bonded ? { bonded: true } : {}), ...(offer.order.promise?.metered ? { metered: true } : {}), ...(listedTotal ? { negotiatedFrom: listedTotal } : {}), ...(opts.via ? { via: opts.via.slice(0, 40) } : {}) }, privateRecord: offer.order });

    // 2. Verify the merchant: registry verdict + proof it controls the badge + offer integrity.
    const merchant = await this.cfg.registry.check(offer.merchant.badge);
    const merchantIssues = [...merchant.issues];
    if (hashOf(offer.order) !== offer.orderHash) merchantIssues.push("order_hash_mismatch");
    if (req.amount !== offer.order.total || req.asset !== offer.order.asset) merchantIssues.push("payment_terms_mismatch");
    // The transfer will carry this memo on chain; it must name this order and nothing else.
    if (req.extra?.memo !== orderMemo(offer.orderHash)) merchantIssues.push("payment_memo_not_order");
    // Pay on delivery: the hold asked for must be the one the signed offer promised (same arbiter, long enough, this order).
    const pod = offer.order.promise?.payOnDelivery;
    if (!!pod !== (req.scheme === HOLD_SCHEME)) merchantIssues.push("payment_scheme_not_promised");
    else if (pod) {
      const ht = req.extra?.hold as { arbiter?: string; until?: number; orderHash?: string } | undefined;
      const pr = offer.order.promise!;
      if (!pr.arbiter || ht?.arbiter !== pr.arbiter || ht.orderHash !== offer.orderHash || typeof ht.until !== "number" || ht.until < Date.parse(pr.deliverBy) + pr.appealSeconds * 1000) merchantIssues.push("hold_terms_not_promised");
      merchantIssues.push(...holdExtraIssues(req.extra));
      // On EVM the escrow's operator captures, so it must be the one the signed offer names (the arbiter's).
      if (req.network.startsWith("eip155:") && (!pr.operator || String(req.extra?.captureAuthorizer ?? "").toLowerCase() !== pr.operator.toLowerCase())) merchantIssues.push("hold_operator_not_promised");
    }
    if (offer.merchantProof.badge !== offer.merchant.badge) merchantIssues.push("merchant_proof_badge_mismatch");
    // The challenge we are asked to sign must be for this merchant, this session and this order;
    // otherwise we could be made to produce a proof that works somewhere else.
    const c = offer.challenge;
    if (c?.audience !== offer.merchant.badge) merchantIssues.push("challenge_audience_not_merchant");
    if (c?.session !== offer.session) merchantIssues.push("challenge_session_mismatch");
    if (c?.orderHash !== offer.orderHash) merchantIssues.push("challenge_order_mismatch");
    if (!(c?.exp >= Math.floor(Date.now() / 1000))) merchantIssues.push("challenge_expired");
    merchantIssues.push(
      ...(await checkBadgeProof(
        offer.merchantProof,
        { audience: badge, orderHash: offer.orderHash, nonce: offerNonce, session: offer.session },
        [merchant.owner, merchant.agentWallet],
        this.cfg.verifier,
      )),
    );
    // On Concordium the payee is the badge's own account; on an EVM chain (Base) it is the address the verified
    // merchant listed for that network in its signed directory listing.
    if (req.network.startsWith("eip155:")) {
      const listedPayTo = this.cfg.directory.listings.directory.listings.find((l) => l.listing.badge === offer!.merchant.badge)?.listing.payTo?.[req.network];
      if (!listedPayTo || listedPayTo.toLowerCase() !== req.payTo.toLowerCase()) merchantIssues.push("payto_not_listed");
    } else if (req.payTo !== merchant.owner && req.payTo !== merchant.agentWallet) merchantIssues.push("payto_not_bound_to_badge");
    // Directory: badge, brand, domain and endpoint bound together; then listed price vs asked price.
    const d = this.cfg.directory;
    const listed = await checkMerchantListing(
      d.listings,
      d.operator,
      { badge: offer.merchant.badge, name: offer.merchant.name, domain: offer.merchant.domain, contactedUrl: merchantUrl },
      { registry: this.cfg.registry, verifier: this.cfg.verifier, domains: d.domains, allowLoopbackEndpoints: d.allowLoopbackEndpoints },
    );
    merchantIssues.push(...listed.issues);
    if (listed.listing) merchantIssues.push(...checkPrices(offer.order, listed.listing, items));
    // Verify & Pay: the age request goes to our owner's wallet, so it must be for this order and ask
    // for the age range only. A merchant fishing for name, nationality or more is refused here.
    if (offer.requires.ageOver && offer.requires.ageRequest) merchantIssues.push(...checkAgeRequest(offer.requires.ageRequest, offer.orderHash, offer.requires.ageOver));
    if (this.cfg.logs) merchantIssues.push(...(await this.checkMerchantLog(merchantUrl, offer.merchant.badge)));
    // x402 offer-and-receipt: a signed offer whose key the listed domain authorises, matching the terms asked.
    const signedOffers = pr.extensions?.[OFFER_RECEIPT] as { info?: { offers?: unknown[] } } | undefined;
    let offerDids: string[] = [];
    if (signedOffers || this.cfg.requireSignedOffers) {
      const domain = listed.listing?.domain;
      offerDids = domain && d.domains.controllers ? controllersFromTxt(await d.domains.controllers(domain).catch(() => [])) : [];
      const v = verifyArtifact<OfferPayload>(signedOffers?.info?.offers?.[0], offerDids, { network: req.network, asset: req.asset, payTo: req.payTo, amount: req.amount, scheme: req.scheme });
      merchantIssues.push(...v.issues.map((i) => `offer_${i}`));
      if (v.payload && domain && !v.payload.resourceUrl.startsWith(`https://${domain}/`)) merchantIssues.push("offer_resource_not_merchant_domain");
      if (v.payload?.validUntil !== undefined && v.payload.validUntil < Math.floor(Date.now() / 1000)) merchantIssues.push("offer_expired");
    }
    const company = this.cfg.proofs ? await this.companyOf(merchantUrl, merchant) : undefined;
    const track = this.cfg.trackRecords ? await this.trackRecordOf(merchantUrl, merchant) : undefined;
    if (track?.issues.length && this.cfg.trackRecords?.require) merchantIssues.push(...track.issues);
    const business = merchant.ownerKind === "business" && (company?.ok || !this.cfg.proofs?.requireCompanyProof);
    const merchantOk = merchant.verified && merchantIssues.length === 0;
    ledger.append({
      type: "counterparty_check",
      actor: badge,
      orderId,
      data: {
        ...summarizeVerdict(merchant, merchantOk, merchantIssues),
        brand: listed.listing?.brand,
        domain: listed.listing?.domain,
        ...(company ? { company: { ok: company.ok, legalName: company.legalName, legalCountry: company.legalCountry, issuer: company.issuer, issues: company.issues } } : {}),
        ...(track ? { trackRecord: track.record ? { ordersPaid: track.record.ordersPaid, complaints: track.record.complaints, refundedByMerchant: track.record.refundedByMerchant, disputes: track.record.disputes, arbiterForBuyer: track.record.arbiterForBuyer, arbiterForMerchant: track.record.arbiterForMerchant, pinned: Boolean(track.record.pinnedTo), witnessed: track.record.pinnedTo?.witnessed === true, since: track.record.since, issues: track.issues } : { issues: track.issues } } : {}),
        business,
      },
      // Kept privately for a dispute file: the merchant's signature over this order (its offer).
      privateRecord: { merchantProof: offer.merchantProof, session: offer.session, x402Offer: signedOffers?.info?.offers?.[0] },
    });

    // 3. Mandate, against settled spend plus everything held by purchases in progress; reserve.
    const amount = BigInt(req.amount);
    const intent = {
      merchant: { badge: merchant.badge, verified: merchantOk, business },
      asset: req.asset,
      amount,
      categories: offer.order.categories,
      description: offer.order.lines.map((l) => `${l.qty}x ${l.name}`).join(", "),
    };
    // A sub-agent checks its ancestors' spend proofs up front (merchants will), so a broken chain is caught here.
    const ancestors = chain ? await this.ancestorTotals(chain) : undefined;
    if (ancestors && "issues" in ancestors) {
      ledger.append({ type: "mandate_check", actor: badge, orderId, data: { decision: "deny", reasons: ancestors.issues, mandate: this.mandateHash } });
      return { status: "denied", stage: "mandate", reasons: ancestors.issues };
    }
    // Reservation: ancestors' budgets are covered by the reserved slices on our path; we check our own.
    const judge = (spent: bigint, hour: number, recent: { amount: bigint; time: number }[], total: bigint) =>
      chain && ancestors && !("issues" in ancestors)
        ? evaluateChain(chain.levels, intent, { spentToday: spent, paymentsLastHour: hour, recent, spentTotal: total })
        : evaluateMandate(this.mandate, intent, spent, new Date(), { paymentsLastHour: hour, recent, spentTotal: total });
    const evaluation = await this.reserveLock.run(() => {
      const ev = judge(this.spentToday() + this.reservedToday(), this.paymentsLastHour(), this.recentPayments(), this.spentTotal());
      if (ev.decision !== "deny") {
        this.reservations.set(orderId, { amount, asset: this.mandate.asset, day: utcDay() });
        hold.id = orderId;
      }
      return ev;
    });
    ledger.append({ type: "mandate_check", actor: badge, orderId, data: { decision: evaluation.decision, reasons: evaluation.reasons, mandate: this.mandateHash, spentToday: evaluation.spentToday, projected: evaluation.projectedToday, reserved: evaluation.decision !== "deny" } });
    if (evaluation.decision === "deny") {
      const reasons = merchantOk ? evaluation.reasons : [...evaluation.reasons, ...merchantIssues.filter((i) => !evaluation.reasons.includes(i))];
      return { status: "denied", stage: merchantOk ? "mandate" : "merchant", reasons, evaluation };
    }

    // 3b. Can the account pay at all (balance, allow list, pause)? Checked before the owner is asked, so nobody
    // approves a payment that cannot happen. Unreadable reads as a refusal (fail closed), as at signing.
    const cannotPay = await this.cfg.rail.fundsIssue?.(req);
    if (cannotPay) {
      ledger.append({ type: "payment_rejected", actor: badge, orderId, data: { reasons: [cannotPay], before: "approval" } });
      return { status: "denied", stage: "seller", reasons: [cannotPay], evaluation };
    }

    // 4. Owner consent when outside the mandate (no lock held while waiting).
    const askOwner = async (reasons: string[]): Promise<ConsentResult | PurchaseOutcome> => {
      const creq = {
        orderId,
        orderHash: offer.orderHash,
        agent: badge,
        owner: this.mandate.owner,
        merchantBadge: merchant.badge,
        merchantName: offer.merchant.name,
        amount,
        asset: req.asset,
        summary: intent.description,
        reasons,
      };
      ledger.append({ type: "consent_requested", actor: badge, orderId, data: { reasons } });
      const answer = await withTimeout(this.cfg.consent.request(creq), this.cfg.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
      if (!answer) {
        ledger.append({ type: "consent_result", actor: badge, orderId, data: { approved: false, method: "timeout" } });
        return { status: "denied", stage: "consent", reasons: ["approval_timeout", ...reasons], evaluation };
      }
      // The approval itself (owner signature or wallet proof) is kept privately, for a dispute file.
      ledger.append({ type: "consent_result", actor: badge, orderId, data: { approved: answer.approved, method: answer.method, textHash: answer.textHash, ...(answer.approver ? { approvers: [answer.approver, ...(answer.quorum ?? []).map((q) => q.approver).filter((a): a is string => typeof a === "string")] } : {}), requestAnchorTx: answer.requestAnchorTx, auditAnchorTx: answer.auditAnchorTx, ...(answer.personRequestAnchorTx ? { personRequestAnchorTx: answer.personRequestAnchorTx } : {}), ...(answer.person ? { verifiedPerson: true } : {}) }, privateRecord: answer.approved ? answer : undefined });
      if (!answer.approved) return { status: "denied", stage: "consent", reasons: ["owner_declined", ...reasons], evaluation };
      return answer;
    };
    let consent: ConsentResult | undefined;
    if (evaluation.decision === "consent") {
      const r = await askOwner(evaluation.reasons);
      if ("status" in r) return r;
      consent = r;
    }

    // 5. Prove our badge and any required attributes, sign the payment.
    const proof = await proveBadge(badge, this.cfg.prover, offer.challenge);
    const attest: AttributeProof[] = [];
    if (offer.requires.ageOver) {
      if (!this.cfg.attributes) return { status: "denied", stage: "seller", reasons: ["age_proof_required_but_no_prover"], evaluation };
      try {
        attest.push(await this.cfg.attributes.prove("age_over", offer.requires.ageOver, offer.challenge.nonce, offer.requires.ageRequest));
      } catch (e) {
        ledger.append({ type: "payment_rejected", actor: badge, orderId, data: { reasons: ["age_proof_not_given"], error: String((e as Error).message).slice(0, 120) } });
        return { status: "denied", stage: "seller", reasons: ["age_proof_not_given"], evaluation };
      }
    }

    // 6. Pay. Under the payment lock: state spend-so-far as what has settled (truthful, and never below
    // what any merchant has received, since every payment of this agent settles under this lock), re-check
    // the mandate with that figure exactly as the merchant will, send, and convert the hold on settlement.
    // If a purchase that started later settled first and pushed this one outside the mandate, release the
    // lock, ask the owner, and try once more. Holds of purchases still in progress are not counted here:
    // each of them already counted this one when it reserved.
    type Attempt = { kind: "needs_approval"; reasons: string[] } | { kind: "done"; outcome: PurchaseOutcome };
    const attempt = (): Promise<Attempt> =>
      this.payLock.run(async (): Promise<Attempt> => {
        const spentBefore = this.spentToday();
        // This purchase holds a reservation already; count everything else (settled + other holds).
        const now = judge(spentBefore, Math.max(0, this.paymentsLastHour() - 1), this.recentPayments(Date.now(), orderId), this.spentTotal({ settledOnly: true }));
        if (now.decision === "deny") return { kind: "done", outcome: { status: "denied", stage: "mandate", reasons: now.reasons, evaluation: now } };
        if (now.decision === "consent" && !consent) return { kind: "needs_approval", reasons: now.reasons };
        const spend = await signSpend({ agent: badge, asset: this.mandate.asset, day: utcDay(), spent: spentBefore.toString(), orderHash: offer.orderHash }, this.cfg.prover);
        const holderKey = this.cfg.credential?.holderPrivateKey;
        const holder = this.mandate.credential && holderKey ? proveHolder(holderKey, { audience: offer.merchant.badge, orderHash: offer.orderHash, session: offer.session, nonce: offer.challenge.nonce }) : undefined;
        const spendProof = this.mandate.spendFrom ? await this.spendProof(this.mandate.spendFrom) : undefined;
        // Signed here, under the payment lock and right after the spend proof: the payment takes the account's
        // next nonce, which merchants require to follow exactly the transactions the proof counts.
        let payment: PaymentPayload;
        try {
          payment = await this.cfg.rail.createPayment(req);
        } catch (e) {
          // The rail names why it would not sign (e.g. asset_insufficient_funds): report that, not just "not signed".
          const why = /refused before signing: ([a-z_]+)/.exec(String((e as Error).message))?.[1];
          const reasons = why ? [why] : ["payment_not_signed"];
          ledger.append({ type: "payment_rejected", actor: badge, orderId, data: { reasons, error: String((e as Error).message).slice(0, 120) } });
          return { kind: "done", outcome: { status: "denied", stage: "seller", reasons, evaluation: now } };
        }
        ledger.append({ type: "payment_signed", actor: badge, orderId, data: { amount: req.amount, asset: req.asset, payTo: req.payTo, network: req.network } });
        const delegation = this.cfg.delegation ? { chain: this.cfg.delegation.chain, spendProofs: await this.cfg.delegation.ancestorSpendProofs() } : undefined;
        const ext = this.mandate.external;
        const evmKey = this.cfg.external?.privateKey;
        const external = ext && evmKey ? signExternal(evmKey, keyOf(ext), { agent: this.cfg.mandate.mandate.agent, audience: offer.merchant.badge, orderHash: offer.orderHash, session: offer.session, nonce: offer.challenge.nonce }) : undefined;
        const mandateHeader: MandateHeader = { mandate: this.cfg.mandate, spend, ...(holder ? { holder } : {}), ...(spendProof ? { spendProof } : {}), ...(delegation ? { delegation } : {}), ...(external ? { external } : {}) };
        const payUrl = new URL(`/orders/${orderId}/pay`, merchantUrl);
        const paymentHeader = encodePaymentSignatureHeader(payment);
        // RFC 9421 / Web Bot Auth: sign the request (covering the x402 payment) with the credential's holder key.
        // sig1: Web Bot Auth (what Signet merchants check); sig2: Visa TAP's payment tag, same key.
        const sigReq = { method: "POST", authority: payUrl.host, path: payUrl.pathname, headers: { "payment-signature": paymentHeader } };
        const agentUrl = this.cfg.agentUrl ?? `https://signet.arnen.ai/agents/${badge}`;
        const httpSig =
          this.mandate.credential && holderKey
            ? mergeSignatureHeaders(
                signRequest(sigReq, holderKey, this.mandate.credential.holderKey, { agentUrl, cover: ["payment-signature"], nonce: randomHex(16) }),
                signRequest(sigReq, holderKey, this.mandate.credential.holderKey, { agentUrl, cover: ["payment-signature"], nonce: randomHex(16), label: "sig2", tag: TAP_PAYER_TAG, ttlSeconds: 480 }),
              )
            : {};
        // AP2 closed payment mandate, for payments within the limits (human not present).
        let ap2Chain: string | undefined;
        const open = now.decision === "allow" && holderKey && this.mandate.credential ? this.cfg.ap2?.openPayment() : undefined;
        if (open) {
          try {
            const { currency, minorDigits } = ap2Currency(req.asset);
            ap2Chain = closePayment(open, {
              holderSeed: holderKey!,
              payee: { id: merchant.badge, name: listed.listing?.brand ?? merchant.badge, website: listed.listing?.domain ? `https://${listed.listing.domain}` : "" },
              amountMinor: toMinor(BigInt(req.amount), this.cfg.ap2?.decimals ?? 6, minorDigits),
              currency,
              transactionId: offer.orderHash,
              instrument: { id: `x402:${this.cfg.rail.network}`, type: "x402" },
              aud: merchant.badge,
              nonce: offer.challenge.nonce,
            });
          } catch (e) {
            ledger.append({ type: "mandate_check", actor: badge, orderId, data: { decision: "note", reasons: ["ap2_not_closed"], error: String((e as Error).message).slice(0, 120) } });
          }
        }
        let payRes: Response;
        try {
          payRes = await this.f(payUrl, {
            method: "POST",
            headers: {
              ...httpSig,
              [H.paymentSignature]: paymentHeader,
              [H.proof]: encodeHeader(proof),
              [H.attest]: encodeHeader(attest),
              [H.mandate]: encodeHeader(mandateHeader),
              ...(consent ? { [H.consent]: encodeHeader(consent) } : {}),
              ...(ap2Chain ? { [H.ap2]: ap2Chain } : {}),
            },
          });
        } catch (e) {
          hold.keep = true;
          ledger.append({ type: "payment_rejected", actor: badge, orderId, data: { reasons: ["payment_outcome_unknown"], error: String((e as Error).message).slice(0, 120) } });
          return { kind: "done", outcome: { status: "denied", stage: "seller", reasons: ["payment_outcome_unknown"], evaluation: now } };
        }
        if (payRes.status !== 200) {
          const body = await payRes.json().catch(() => ({}));
          const reasons = (body as { reasons?: string[] }).reasons ?? [`status_${payRes.status}`];
          // Submitted, not decided (core/settlement.ts): the money may have moved. Keep the spend hold, record the
          // transaction so our spend proof counts it, and leave the order to reconcile() once the chain decides.
          const unknownTx = (body as { txHash?: unknown }).txHash;
          if (reasons.includes(SETTLEMENT_UNKNOWN) && typeof unknownTx === "string") {
            hold.keep = true;
            ledger.append({ type: "payment_unknown", actor: badge, orderId, data: { txHash: unknownTx, amount: req.amount, asset: req.asset, payTo: req.payTo, merchant: merchant.badge } });
            return { kind: "done", outcome: { status: "denied", stage: "seller", reasons: ["payment_outcome_unknown", `${SETTLEMENT_UNKNOWN}:${unknownTx}`], evaluation: now } };
          }
          ledger.append({ type: "payment_rejected", actor: badge, orderId, data: { reasons } });
          return { kind: "done", outcome: { status: "denied", stage: "seller", reasons, evaluation: now } };
        }
        const settle = decodePaymentResponseHeader(payRes.headers.get(H.paymentResponse) ?? "");
        const receipt = (await payRes.json()) as Receipt;
        // Convert the hold: the settled entry and the removal happen together (no await in between).
        ledger.append({ type: "payment_settled", actor: badge, orderId, data: { amount: req.amount, asset: req.asset, txHash: settle.transaction, network: settle.network, merchant: merchant.badge, ...(req.scheme === HOLD_SCHEME ? { held: true, lockId: (settle.extensions?.[HOLD_SCHEME] as { lockId?: string } | undefined)?.lockId } : {}) } });
        this.reservations.delete(orderId);
        hold.id = undefined;
        // Money has moved, so this cannot undo the purchase; it records whether the receipt is usable evidence.
        const receiptIssues: string[] = [];
        if (!(await verifySigned(this.cfg.verifier, receipt.merchantSignature, "signet-receipt", receiptBody(receipt), [merchant.owner, merchant.agentWallet]))) receiptIssues.push("bad_merchant_signature");
        if (receipt.orderHash !== offer.orderHash || receipt.orderId !== orderId) receiptIssues.push("order_mismatch");
        if (receipt.paid !== req.amount || receipt.asset !== req.asset || receipt.payTo !== req.payTo) receiptIssues.push("terms_mismatch");
        if (receipt.txHash !== settle.transaction) receiptIssues.push("tx_mismatch");
        if (receipt.buyer !== badge || receipt.payer !== this.cfg.prover.account) receiptIssues.push("buyer_mismatch");
        // The x402 signed receipt, when the merchant signs offers: portable proof of payment for this payer.
        const x402Receipt = (settle.extensions?.[OFFER_RECEIPT] as { info?: { receipt?: unknown } } | undefined)?.info?.receipt;
        if (signedOffers) {
          const rv = verifyArtifact<ReceiptPayload>(x402Receipt, offerDids, { payer: this.cfg.prover.account, network: settle.network });
          receiptIssues.push(...rv.issues.map((i) => `x402_receipt_${i}`));
        }
        // Digital goods: the merchant's signed content for this order (agent-to-agent commerce).
        const digital = decodeHeader<DigitalDelivery>(payRes.headers.get(H.content) ?? undefined);
        let content: unknown;
        if (digital) {
          const ok = digital.orderId === orderId && digital.orderHash === offer.orderHash && (await verifySigned(this.cfg.verifier, digital.signature, "signet-content", { orderId, orderHash: offer.orderHash, contentHash: hashOf(digital.content) }, [merchant.owner, merchant.agentWallet]));
          if (ok) content = digital.content;
          else receiptIssues.push("content_bad_signature");
        }
        // Where to settle this order later (public merchant facts only), so a restarted agent can still clear it.
        const settleAt = { merchantUrl, merchantBadge: merchant.badge, merchantAccounts: [merchant.owner, merchant.agentWallet], payTo: req.payTo };
        ledger.append({ type: "delivery", actor: badge, orderId, data: { receiptHash: hashOf(receipt), receiptOk: receiptIssues.length === 0, receiptIssues, ...(content !== undefined ? { contentHash: hashOf(content) } : {}), settle: settleAt }, privateRecord: receipt });
        void this.publishLog();
        // Metered: the session secret for /use and /close (kept privately, so a restarted agent can still close it).
        const sessionSecret = payRes.headers.get(H.session);
        if (sessionSecret && /^[0-9a-f]{64}$/.test(sessionSecret)) {
          this.sessions.set(orderId, sessionSecret);
          ledger.append({ type: "clearing", actor: badge, orderId, data: { event: "session_opened", cap: offer.order.lines[0]?.qty }, privateRecord: { sessionSecret } });
        }
        this.paidOrders.set(orderId, { merchantUrl, order: offer.order, orderHash: offer.orderHash, merchantBadge: merchant.badge, merchantAccounts: [merchant.owner, merchant.agentWallet], payTo: req.payTo });
        return { kind: "done", outcome: { status: "paid", receipt, evaluation: now, consent, ...(content !== undefined ? { content } : {}) } };
      });

    let result = await attempt();
    if (result.kind === "needs_approval") {
      const r = await askOwner(result.reasons);
      if ("status" in r) return r;
      consent = r;
      result = await attempt();
    }
    return result.kind === "done" ? result.outcome : { status: "denied", stage: "consent", reasons: ["approval_required"], evaluation };
  }
}

interface Hold {
  id?: string;
  keep: boolean;
}

/** Spec: no answer from the owner in 10 minutes means no. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;

/** Fetches a receipt's inclusion proof from the merchant; undefined while its batch is not anchored yet. */
export async function fetchReceiptProof(merchantUrl: string, orderId: string, f: typeof fetch = fetch): Promise<ReceiptProof | undefined> {
  const r = await f(new URL(`/receipts/${encodeURIComponent(orderId)}`, merchantUrl));
  return r.status === 200 ? ((await r.json()) as ReceiptProof) : undefined;
}

/** Fetches and checks the merchant's company proof; any failure is a "not proven" verdict, never an exception. */
async function fetchCompanyProof(f: typeof fetch, merchantUrl: string): Promise<CompanyProof | undefined> {
  try {
    const r = await f(new URL("/.well-known/signet-company", merchantUrl));
    if (r.status !== 200) return undefined;
    const text = await r.text();
    if (text.length > 256 * 1024) return undefined;
    return JSON.parse(text) as CompanyProof;
  } catch {
    return undefined;
  }
}

export function summarizeVerdict(v: BadgeVerdict, ok: boolean, issues: string[]) {
  return { badge: v.badge, ok, active: v.active, cardHashMatches: v.cardHashMatches, ownerKind: v.ownerKind, identityProvider: v.identityProvider, issues };
}
