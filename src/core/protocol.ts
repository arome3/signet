import type { BadgeProof, Challenge } from "./challenge.js";
import type { InclusionProof, LedgerEntry } from "./ledger.js";
import type { HolderProof } from "./credential.js";
import type { SpendProof } from "./spendproof.js";
import type { DelegationProof } from "./delegation.js";
import type { ExternalProof } from "./external-agent.js";
import type { OrderPromise } from "./clearing.js";
import type { SignedMandate, SignedSpend } from "./mandate.js";
import type { AccountSignature } from "./signing.js";
import type { AttributeProof, ConsentResult } from "./types.js";

/**
 * Signet wire protocol, layered on x402 v2.
 *
 *   1. Buyer  -> POST /orders                 body: { items }, headers X-SIGNET-AGENT: <badge>,
 *                                             X-SIGNET-NONCE: <buyer nonce>. Unverified agents get 403 here,
 *                                             before they are ever asked to pay.
 *   2. Seller <- 402, PAYMENT-REQUIRED header (official x402 v2 encoding) whose
 *                `extensions.signet` carries a SignetOffer: the order, the merchant's badge,
 *                the merchant's proof of controlling that badge (signed over the buyer nonce),
 *                a challenge for the buyer, and any attribute requirements (e.g. age_over 18).
 *                `accepts[0].extra.memo` is "signet:<orderHash>": the transfer must carry it on chain.
 *   3. Buyer verifies the merchant, checks its mandate, asks the owner if needed, then
 *      -> POST /orders/:id/pay with
 *         PAYMENT-SIGNATURE (x402 payload, sponsored Concordium transfer, sender-signed)
 *         X-SIGNET-PROOF   (BadgeProof over the seller challenge)
 *         X-SIGNET-MANDATE (MandateHeader: owner-signed mandate + agent-signed spend-so-far)
 *         X-SIGNET-ATTEST  (AttributeProof[])
 *         X-SIGNET-CONSENT (ConsentResult with the owner's signature, when consent was needed)
 *   4. Seller re-checks everything itself (buyer proof, mandate signature and published hash,
 *      mandate decision on its own order, spend-so-far, owner approval, age, payer), then
 *      verifies+settles via the facilitator and returns 200 with PAYMENT-RESPONSE and the receipt.
 */
export const H = {
  paymentRequired: "PAYMENT-REQUIRED",
  paymentSignature: "PAYMENT-SIGNATURE",
  paymentResponse: "PAYMENT-RESPONSE",
  agent: "X-SIGNET-AGENT",
  nonce: "X-SIGNET-NONCE",
  proof: "X-SIGNET-PROOF",
  attest: "X-SIGNET-ATTEST",
  consent: "X-SIGNET-CONSENT",
  mandate: "X-SIGNET-MANDATE",
  /** Digital goods (data, API results) delivered with the payment, signed by the merchant: DigitalDelivery. */
  content: "X-SIGNET-CONTENT",
  /** AP2 v0.2 closed payment mandate (SD-JWT + KB-SD-JWT) for payments within the owner's limits. */
  ap2: "X-AP2-MANDATE",
  /** External agents without a badge: their CIS-8 key (ExternalKey JSON), sent with POST /orders. */
  externalKey: "X-SIGNET-EXTERNAL-KEY",
  /** Metered session (x402 upto on a lock): the secret for /use and /close, given only in the /pay response. */
  session: "X-SIGNET-SESSION",
  /** Paid access (seller paywall): the order whose session secret unlocks a protected route. */
  order: "X-SIGNET-ORDER",
} as const;

/** What a data or API agent hands over once paid, signed so the buyer can prove what it received. */
export interface DigitalDelivery {
  v: 1;
  orderId: string;
  orderHash: string;
  content: unknown;
  /** Merchant's signature over { orderId, orderHash, contentHash } (and `n` for a metered call). */
  signature: import("./signing.js").AccountSignature;
  /** Metered session: which call this is (1-based). */
  n?: number;
}

export interface MandateHeader {
  mandate: SignedMandate;
  spend: SignedSpend;
  /** Signature by the mandate credential's holder key over this order (when the mandate has a credential). */
  holder?: HolderProof;
  /** Every transaction the agent account sent since the mandate's `spendFrom` (when the mandate has one). */
  spendProof?: SpendProof;
  /** A sub-agent paying under the owner's mandate: the signed delegation chain and its ancestors' spend proofs. */
  delegation?: DelegationProof;
  /** personal_sign of this order by the EVM key the mandate names (when the mandate has `external`). */
  external?: ExternalProof;
}

export interface OrderLine {
  sku: string;
  name: string;
  qty: number;
  unitPrice: string;
  category: string;
}

export interface Order {
  id: string;
  merchant: string;
  lines: OrderLine[];
  /** Σ lines − discount. */
  total: string;
  /**
   * Agreed in negotiation (core/negotiation.ts): taken off the listed prices, which stay unchanged in the
   * lines (so they still match the signed directory). In the order hash, so the merchant signed it.
   */
  discount?: string;
  asset: string;
  categories: string[];
  createdAt: string;
  /** Clearing promise (delivery deadline, refund and appeal windows); part of the order hash. */
  promise?: OrderPromise;
}

export interface SignetOffer {
  merchant: { badge: string; name: string; domain?: string };
  order: Order;
  orderHash: string;
  /** Session id for this exchange; the merchant proof and the buyer challenge both carry it. */
  session: string;
  /** Merchant proves it controls its badge, signed over the buyer's nonce. */
  merchantProof: BadgeProof;
  /** The buyer must sign this. */
  challenge: Challenge;
  requires: {
    ageOver?: number;
    /** Live mode: anchored Concordium VerificationRequestV1 (CCDVRA) the buyer must answer. */
    ageRequest?: unknown;
    /** Payer badge must belong to an account issued by an agent identity provider. */
    agentAccount?: boolean;
  };
  /** The merchant takes signed counter-offers on this quote (core/negotiation.ts), for up to this many rounds. */
  negotiable?: { maxRounds: number };
}

export interface PayRequestHeaders {
  proof: BadgeProof;
  attest: AttributeProof[];
  consent?: ConsentResult;
}

/** What the merchant states about a settled order, signed with its badge account. */
export interface ReceiptBody {
  v: 1;
  orderId: string;
  orderHash: string;
  paid: string;
  asset: string;
  network: string;
  txHash: string;
  explorer?: string;
  /** Buyer agent badge and the account that paid. */
  buyer: string;
  payer: string;
  /** Merchant badge and the account that received the funds. */
  merchant: string;
  payTo: string;
  /** Hash of the owner-signed mandate the merchant checked. */
  mandateHash?: string;
  settledAt: string;
  /** Pay on delivery (core/hold.ts): `txHash` funded this lock; `paid` is held until the agent captures. */
  hold?: { lockId: string; until: string };
}

export interface Receipt extends ReceiptBody {
  merchantSignature: AccountSignature;
}

/**
 * A receipt plus everything needed to check it without trusting the merchant: the merchant's log
 * entry that commits to it, the Merkle path to the anchored root, and the anchor transaction.
 * Served by the merchant at GET /receipts/:orderId once the entry's batch is anchored.
 */
export interface ReceiptProof extends InclusionProof {
  v: 1;
  receipt: Receipt;
  entry: LedgerEntry;
}
