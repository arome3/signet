import { complaintHash, deliveryShortfall } from "../core/clearing.js";
import type { LedgerEntry } from "../core/ledger.js";
import { utcDay } from "../core/mandate.js";
import type { Order } from "../core/protocol.js";
import type { ClearingView, MerchantView } from "./merchant.js";

/**
 * What the merchant sees, computed from its own hash-chained ledger (public entries plus the private records
 * it keeps next to them: the full order and the receipt) and, when the merchant runs in this process, its
 * in-memory clearing records (signed delivery notes, complaints, rulings). Pure, so it is testable.
 */
export type MerchantOrderStatus = "awaiting_payment" | "not_completed" | "paid" | "refused" | "disputed" | "refunded" | "ruled" | "negotiated";

/** A quote still unpaid after this long was abandoned by the buyer. */
export const QUOTE_ABANDONED_AFTER_MS = 10 * 60_000;

export interface MerchantOrder {
  orderId: string;
  at: string;
  /** Time of the order's latest ledger entry. */
  last: string;
  status: MerchantOrderStatus;
  /** The buyer agent's badge. */
  buyer?: string;
  /** The account that paid (the badge's agentWallet). */
  payer?: string;
  items: { sku: string; name: string; qty: number; unitPrice: string }[];
  total?: string;
  asset?: string;
  categories: string[];
  ageOver?: number;
  /** How the buyer's owner approved a payment outside the mandate, if they had to. */
  ownerApproval?: { method?: string };
  /** Why the payment was refused. */
  reasons: string[];
  /** Refusals after payment (a complaint that was not authorised or came too late). */
  laterRefusals: string[];
  paymentTx?: string;
  receiptHash?: string;
  /** Pay on delivery / metered: held in the buyer's lock, then captured (and the rest released). */
  hold?: { held: string; captured?: string; released?: string; used?: number };
  /** Negotiation on this quote: the rounds and, when agreed, the price of the offer that replaced it. */
  negotiation?: { rounds: number; price?: string };
  /** Discount on this order agreed in negotiation (listed prices unchanged). */
  discount?: string;
  /** The merchant's own signed delivery note: what it says was handed over, and what that leaves short. */
  delivery?: { noteHash: string; lines?: { sku: string; qty: number }[]; shortfall?: string[]; deliveredAt?: string };
  complaint?: { hash: string; failed?: string[]; refund?: string; filedAt?: string; noteConfirms?: boolean };
  refund?: { amount?: string; tx?: string; by?: string };
  ruling?: { outcome: "refunded" | "rejected"; refund?: string; reason?: string; decidedAt?: string };
  finality?: "provisional" | "final";
  provisionalUntil?: string;
}

export interface MerchantSnapshotInput {
  entries: readonly LedgerEntry[];
  /** The ledger's private records (AuditLedger.privateRecord), for order lines and receipts. */
  privateRecord?: (seq: number) => { record: unknown } | undefined;
  /** In-memory clearing records from the merchant app (MerchantView.clearing). */
  clearing?: ClearingView[];
  log?: ReturnType<MerchantView["log"]>;
  /** The asset sales are counted in. */
  asset: string;
}

export interface MerchantSnapshot {
  today: { day: string; sales: string; refunds: string; net: string; paid: number; refused: number };
  orders: MerchantOrder[];
  /** Agents turned away before any order was quoted (unverified badge, no badge). */
  turnedAway: { at: string; buyer?: string; reasons: string[] }[];
  /** Complaints still waiting for the arbiter. */
  openComplaints: number;
  ledger: { entries: number; head?: string; lastAnchor?: { tx: string; seq: number }; unanchored: number };
  log?: ReturnType<MerchantView["log"]>;
}

const big = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : 0n);
const strs = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

export function merchantSnapshot(input: MerchantSnapshotInput, now = new Date()): MerchantSnapshot {
  const { entries } = input;
  const day = utcDay(now);
  const orders = new Map<string, MerchantOrder>();
  const turnedAway: MerchantSnapshot["turnedAway"] = [];
  let sales = 0n;
  let refunds = 0n;
  let lastAnchor: MerchantSnapshot["ledger"]["lastAnchor"];

  const order = (e: LedgerEntry) => {
    let o = orders.get(e.orderId!);
    if (!o) orders.set(e.orderId!, (o = { orderId: e.orderId!, at: e.ts, last: e.ts, status: "awaiting_payment", items: [], categories: [], reasons: [], laterRefusals: [] }));
    return o;
  };
  const fromOrder = (o: MerchantOrder, rec: Order) => {
    o.items = rec.lines.map((l) => ({ sku: l.sku, name: l.name, qty: l.qty, unitPrice: l.unitPrice }));
    o.total ??= rec.total;
    o.asset ??= rec.asset;
    if (!o.categories.length) o.categories = [...rec.categories];
  };

  for (const e of entries) {
    const d = e.data;
    if (e.type === "anchor") lastAnchor = { tx: String(d.txHash ?? ""), seq: e.seq };
    if (!e.orderId) {
      if (e.type === "payment_rejected") {
        const prev = entries[e.seq - 1];
        const buyer = prev?.type === "counterparty_check" ? (prev.data.badge as string | undefined) : undefined;
        turnedAway.push({ at: e.ts, buyer, reasons: strs(d.reasons) });
      }
      continue;
    }
    const o = order(e);
    o.last = e.ts;
    switch (e.type) {
      case "request": {
        o.buyer = d.buyer as string | undefined;
        o.total = String(d.total ?? "");
        o.asset = String(d.asset ?? "");
        o.categories = strs(d.categories);
        if (typeof d.ageOver === "number") o.ageOver = d.ageOver;
        if (typeof d.discount === "string") o.discount = d.discount;
        const rec = input.privateRecord?.(e.seq)?.record as Order | undefined;
        if (rec?.lines) fromOrder(o, rec);
        break;
      }
      case "payment_rejected":
        if (o.paymentTx) o.laterRefusals.push(...strs(d.reasons));
        else {
          o.status = "refused";
          o.reasons.push(...strs(d.reasons));
        }
        break;
      case "payment_verified": {
        o.payer = d.payer as string | undefined;
        const c = d.consent as { method?: string } | undefined;
        if (c) o.ownerApproval = { method: c.method };
        break;
      }
      case "payment_settled":
        o.status = "paid";
        o.paymentTx = String(d.txHash ?? "");
        // A hold is not a sale yet: only what the buyer captures is (see "captured" below).
        if (d.held === true) o.hold = { held: String(d.amount ?? "") };
        else if (utcDay(new Date(e.ts)) === day && d.asset === input.asset) sales += big(d.amount);
        break;
      case "negotiation":
        o.negotiation = { rounds: (o.negotiation?.rounds ?? 0) + 1, ...(d.answer === "accept" || d.answer === "final" ? { price: String(d.price ?? "") } : {}) };
        if (d.answer === "accept" || d.answer === "final") o.status = "negotiated";
        break;
      case "delivery":
        o.receiptHash = d.receiptHash as string | undefined;
        break;
      case "clearing": {
        if (typeof d.provisionalUntil === "string") o.provisionalUntil = d.provisionalUntil;
        if (o.hold && d.event === "used") o.hold.used = (o.hold.used ?? 0) + 1;
        if (o.hold && d.event === "captured") {
          o.hold.captured = String(d.captured ?? "");
          o.hold.released = String(d.released ?? "");
          if (utcDay(new Date(e.ts)) === day && o.asset === input.asset) sales += big(d.captured);
        }
        if (d.state === "delivered") o.delivery = { noteHash: String(d.ref ?? "") };
        if (d.state === "disputed") {
          o.status = "disputed";
          o.complaint = { hash: String(d.ref ?? "") };
        }
        if (d.state === "refunded") {
          o.status = "refunded";
          o.refund = { amount: d.refund as string | undefined, tx: d.ref as string | undefined, by: d.by as string | undefined };
          if (utcDay(new Date(e.ts)) === day && o.asset === input.asset) refunds += big(d.refund);
        }
        if (d.state === "rejected") o.status = "ruled";
        break;
      }
    }
  }

  // The merchant's in-memory clearing records add what the ledger only commits to by hash.
  for (const c of input.clearing ?? []) {
    const o = orders.get(c.record.orderId);
    if (!o) continue;
    if (!o.items.length) fromOrder(o, c.order);
    const note = c.record.delivery?.note;
    if (note) {
      const own = deliveryShortfall(c.order, note);
      o.delivery = { noteHash: o.delivery?.noteHash ?? "", lines: note.lines, shortfall: own.failed, deliveredAt: note.deliveredAt };
      const k = c.record.complaint;
      if (k) {
        const confirms = big(k.refund) <= own.refund && k.failed.every((f) => own.failed.includes(f));
        o.complaint = { hash: complaintHash(k), failed: k.failed, refund: k.refund, filedAt: k.filedAt, noteConfirms: confirms };
      }
    }
    const r = c.record.resolution?.resolution;
    if (r) {
      if (r.by === "arbiter") o.ruling = { outcome: r.outcome, refund: r.refund, reason: r.reason, decidedAt: r.decidedAt };
      if (r.outcome === "refunded") {
        // Older ledgers did not record the refund amount on the clearing entry; the resolution has it.
        if (o.refund && !o.refund.amount) {
          o.refund.amount = r.refund;
          if (utcDay(new Date(r.decidedAt)) === day && o.asset === input.asset) refunds += big(r.refund);
        }
        if (o.refund) o.refund.by ??= r.by;
      }
    }
  }

  let paid = 0;
  let refused = 0;
  for (const o of orders.values()) {
    o.reasons = [...new Set(o.reasons)];
    o.laterRefusals = [...new Set(o.laterRefusals)];
    if (o.provisionalUntil) o.finality = now.getTime() >= Date.parse(o.provisionalUntil) ? "final" : "provisional";
    if (o.status === "awaiting_payment" && now.getTime() - Date.parse(o.last) > QUOTE_ABANDONED_AFTER_MS) o.status = "not_completed";
    if (utcDay(new Date(o.at)) === day) {
      if (o.paymentTx) paid++;
      if (o.status === "refused") refused++;
    }
  }
  for (const t of turnedAway) if (utcDay(new Date(t.at)) === day) refused++;

  const list = [...orders.values()].sort((a, b) => (a.at < b.at ? 1 : -1));
  return {
    today: { day, sales: sales.toString(), refunds: refunds.toString(), net: (sales > refunds ? sales - refunds : 0n).toString(), paid, refused },
    orders: list,
    turnedAway: turnedAway.reverse(),
    openComplaints: list.filter((o) => o.status === "disputed").length,
    ledger: { entries: entries.length, head: entries.at(-1)?.hash, lastAnchor, unanchored: entries.length - (lastAnchor ? lastAnchor.seq + 1 : 0) },
    log: input.log,
  };
}
