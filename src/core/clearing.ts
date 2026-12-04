import { hashOf } from "./canonical.js";
import type { Order } from "./protocol.js";
import type { AccountSignature } from "./signing.js";

/**
 * Clearing: what happens after an allowed payment when the order goes wrong.
 *
 * Authorization answers "was the agent allowed to pay?"; clearing answers "did the owner get what was
 * promised, and what settlement follows?" (RAILS, arXiv 2606.08790: payment, authorization and an LLM
 * judge are each not clearing). Signet's version, in x402 auth-capture vocabulary:
 *  - the merchant's signed offer carries a promise (delivery deadline, refund window, appeal window),
 *    so the order hash commits to it;
 *  - after capture the merchant signs a delivery note; the buyer checks it line by line against the order;
 *  - a shortfall becomes a complaint authorised by the owner (wallet approval bound to the complaint);
 *  - the merchant refunds (a transfer with memo signet-refund:<orderHash>) or contests, and a named human
 *    arbiter rules; never an LLM judge alone (RAILS measured LLM judges clearing defective work up to
 *    96.7% of the time);
 *  - every outcome is PROVISIONAL until its appeal window passes, then FINAL. Every step is a ledger entry.
 */
export interface OrderPromise {
  /** ISO time by which the goods are delivered. */
  deliverBy: string;
  /** ISO time until which the owner may complain. */
  refundUntil: string;
  /** Seconds an outcome stays provisional (open to appeal). */
  appealSeconds: number;
  /** What a delivery is checked against. */
  acceptance: "lines_and_quantities";
  /** The human arbiter whose signed rulings settle contested complaints (named in the offer, so in the order hash). */
  arbiter?: string;
  /** The merchant locks the refundable amount for the buyer right after payment (core/bond.ts). */
  bonded?: boolean;
  /** Pay on delivery: the agent pays with a lock it captures from after delivery (core/hold.ts). Needs `arbiter`. */
  payOnDelivery?: boolean;
  /**
   * Pay on delivery on an EVM chain: the arbiter's escrow operator address (x402 auth-capture
   * `captureAuthorizer`, core/escrow.ts). In the order hash, so the agent pays only into that operator's escrow.
   */
  operator?: string;
  /**
   * Metered (x402 `upto` on a lock; needs payOnDelivery): the order quantity is a cap; the agent uses units in
   * a session, the merchant's signed note at close says how many, and the agent captures only those.
   */
  metered?: boolean;
}

export interface DeliveryNote {
  v: 1;
  orderId: string;
  orderHash: string;
  lines: { sku: string; qty: number }[];
  deliveredAt: string;
  note?: string;
}

export interface SignedDeliveryNote {
  note: DeliveryNote;
  merchantSignature: AccountSignature;
}

export interface Complaint {
  v: 1;
  orderId: string;
  orderHash: string;
  /** Failed acceptance checks, e.g. "missing:eggs:1", "unexpected:wine-2019:1". */
  failed: string[];
  /** Refund asked, atomic units of `asset`. */
  refund: string;
  asset: string;
  /** Hashes of evidence kept off chain (photos, messages). */
  evidence: string[];
  filedAt: string;
}

/** The owner's approval of a complaint is bound to this hash (never to the order hash a payment approval used). */
export const complaintHash = (c: Complaint) => hashOf({ purpose: "signet-complaint", complaint: c });

export type Outcome = "refunded" | "rejected";

export interface Resolution {
  v: 1;
  orderId: string;
  orderHash: string;
  complaintHash: string;
  outcome: Outcome;
  refund: string;
  refundTx?: string;
  by: "merchant" | "arbiter";
  reason: string;
  decidedAt: string;
}

export interface SignedResolution {
  resolution: Resolution;
  signature: AccountSignature;
}

export type ClearingState = "captured" | "delivered" | "disputed" | "refunded" | "rejected";

export interface ClearingRecord {
  orderId: string;
  orderHash: string;
  state: ClearingState;
  promise?: OrderPromise;
  delivery?: SignedDeliveryNote;
  complaint?: Complaint;
  resolution?: SignedResolution;
  /** Until then the current outcome may be appealed; afterwards it is final. */
  provisionalUntil: string;
  history: { state: ClearingState; at: string; ref?: string }[];
  /** As served by the merchant: whether the appeal window has passed. */
  finality?: "provisional" | "final";
  /** The refund bond (a lock the arbiter can pay the buyer from), when the promise is bonded. */
  bond?: { lockId: string; tx: string; until: string };
  /** Pay on delivery: the agent's lock, and what it captured from it. */
  hold?: { lockId: string; tx: string; until: string; held: string; captured?: string; captureTx?: string; releaseTx?: string };
  /** Metered session: units used of the cap; closed once the merchant signed the usage note. */
  usage?: { sku: string; cap: number; used: number; closed: boolean };
}

export function finality(r: ClearingRecord, now = new Date()): "provisional" | "final" {
  return now.getTime() >= Date.parse(r.provisionalUntil) ? "final" : "provisional";
}

/**
 * Compares a delivery note with the order: every ordered line must be delivered in full; anything else
 * delivered is unexpected. The refund is the price of what is missing.
 */
export function deliveryShortfall(order: Order, note: DeliveryNote): { failed: string[]; refund: bigint } {
  const delivered = new Map<string, number>();
  for (const l of note.lines) delivered.set(l.sku, (delivered.get(l.sku) ?? 0) + Math.max(0, Math.trunc(l.qty)));
  const failed: string[] = [];
  let refund = 0n;
  for (const l of order.lines) {
    const got = Math.min(delivered.get(l.sku) ?? 0, l.qty);
    delivered.set(l.sku, (delivered.get(l.sku) ?? 0) - got);
    if (got < l.qty) {
      failed.push(`missing:${l.sku}:${l.qty - got}`);
      refund += BigInt(l.unitPrice) * BigInt(l.qty - got);
    }
  }
  for (const [sku, n] of delivered) if (n > 0) failed.push(`unexpected:${sku}:${n}`);
  if (note.orderId !== order.id || note.orderHash !== hashOf(order)) failed.push("note_not_for_this_order");
  // A negotiated discount scales the refund: never more back than the share of what was actually paid.
  if (order.discount && /^\d+$/.test(order.discount)) {
    const list = order.lines.reduce((t, l) => t + BigInt(l.unitPrice) * BigInt(l.qty), 0n);
    if (list > 0n) refund = (refund * (list - BigInt(order.discount))) / list;
  }
  return { failed, refund };
}

export const REFUND_MEMO_PREFIX = "signet-refund:";
export const refundMemo = (orderHash: string) => REFUND_MEMO_PREFIX + orderHash;
