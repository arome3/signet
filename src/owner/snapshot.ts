import type { LedgerEntry } from "../core/ledger.js";
import { mandateHash, utcDay, type SignedMandate } from "../core/mandate.js";

/**
 * What the owner sees, computed from the agent's own hash-chained ledger and the signed mandate only.
 * No personal data: the ledger's public entries carry badges, amounts, reasons and transaction hashes.
 */
export type OrderStatus = "paid" | "refunded" | "refused" | "waiting" | "declined" | "not_completed";

/** An order still "waiting" after this long was abandoned (the agent stopped, or the run ended). */
export const ABANDONED_AFTER_MS = 10 * 60_000;

export interface OwnerOrder {
  orderId: string;
  at: string;
  /** Time of the order's latest ledger entry. */
  last: string;
  status: OrderStatus;
  /** The payment was sent but the shop never confirmed it: it may have been paid (status stays "waiting"). */
  unconfirmed?: boolean;
  merchant: { badge?: string; brand?: string; domain?: string; verified?: boolean; business?: boolean; legalName?: string; legalCountry?: string; track?: { ordersPaid: number; complaints: number; disputes: number; arbiterForBuyer: number; witnessed: boolean } };
  total?: string;
  asset?: string;
  categories: string[];
  /** Why the owner was asked, and how they answered. */
  approval?: { reasons: string[]; approved?: boolean; method?: string; approvers?: number; /** Strong approval: a verified person also confirmed in the ID app. */ verifiedPerson?: boolean };
  /** Negotiated (core/negotiation.ts): the merchant's first price, before the agreed one (total). */
  negotiatedFrom?: string;
  /** Sold per use (x402 upto on a lock): the order quantity was a cap. */
  metered?: boolean;
  /** Bought by a sub-agent this many delegation links below the owner's agent. */
  delegated?: number;
  /** Bought by another of the owner's agents (e.g. "your external agent"), from its own log and mandate. */
  by?: string;
  /** The connected app that asked the agent to buy this (its name on the owner page), from the agent's log. */
  askedBy?: string;
  /** The merchant promised a refund bond; `ok` is set once the agent has checked the lock on chain. */
  bond?: { ok?: boolean; issues: string[]; lockId?: string };
  /** Pay on delivery: held in a lock, then captured for what arrived; the rest came back. */
  hold?: { held: string; lockId?: string; captured?: string; released?: string; captureTx?: string; failed?: string[]; refused?: string[]; metered?: boolean };
  reasons: string[];
  paymentTx?: string;
  refund?: { amount?: string; tx?: string; failed?: string[] };
  /** What was bought (from the agent's private order record; added by the owner page, absent once erased). */
  items?: { name: string; qty: number; unitPrice: string }[];
  /** The merchant's signed receipt (its hash) and where it was bought: the order's trust card link. */
  receipt?: { hash: string; merchantUrl?: string };
}

/**
 * Human oversight (EU AI Act Art. 26(5) and Art. 14(4)(e)): a deployer that has reason to think the system
 * presents a risk suspends it. A run of refusals is that reason in Signet: merchants refusing the agent again
 * and again means it is being steered (a hidden prompt, a cloned shop, an inflated price) or misconfigured.
 * The owner page raises an alert and points to Stop when, inside the window, at least `minRefusals` attempts
 * were refused and refusals are at least `rate` of all attempts.
 */
export interface RefusalAlertPolicy {
  windowMinutes: number;
  minRefusals: number;
  rate: number;
}
export const DEFAULT_REFUSAL_ALERT: RefusalAlertPolicy = { windowMinutes: 60, minRefusals: 3, rate: 0.5 };

export interface RefusalAlert {
  refused: number;
  attempts: number;
  windowMinutes: number;
  /** Most frequent refusal reasons in the window, most frequent first. */
  reasons: { reason: string; count: number }[];
  /** The first refusal in the window. */
  since: string;
}

export interface OwnerSnapshot {
  agent: string;
  owner: string;
  mandateHash: string;
  limits: { asset: string; perPayment: string; daily: string; hard: string; perHour?: number; splitWindowMinutes?: number; approvals?: { approvers: number; tiers: { above: string; required: number }[] }; validFrom?: string; validUntil: string; blocked: string[]; askFirst: string[]; allowed: string[]; verifiedBusinessesOnly: boolean };
  credential: { registry?: string; holderKey?: string };
  /** reserved: daily slices set aside for sub-agents (core/delegation.ts); their spending is inside it. */
  today: { day: string; spent: string; refunded: string; remaining: string; reserved?: string; largest: string };
  /** Every payment in the mandate's currency since the log began, and what came back: the hard limit's view. */
  lifetime: { spent: string; refunded: string };
  orders: OwnerOrder[];
  /** Refusals that happened before any order existed (for example the agent's own credential check). */
  standalone: { at: string; reasons: string[] }[];
  ledger: { entries: number; head?: string };
  /** Set when refusals in the recent window cross the policy: the owner should consider Stop. */
  alert?: RefusalAlert;
}

/**
 * Refusals against attempts in the window ending `now`: orders by when they started (refused by a merchant or
 * the agent's own checks, or declined by the owner), plus refused attempts that never became an order.
 */
export function refusalAlert(orders: OwnerOrder[], standalone: OwnerSnapshot["standalone"], now: Date, policy: RefusalAlertPolicy = DEFAULT_REFUSAL_ALERT): RefusalAlert | undefined {
  const from = now.getTime() - policy.windowMinutes * 60_000;
  const inWindow = (t: string) => {
    const x = Date.parse(t);
    return x >= from && x <= now.getTime();
  };
  const refusals = [
    // The owner's own "no" (or a missed approval) is not a sign of a steered agent: only refusals by the checks count.
    ...orders.filter((o) => inWindow(o.at) && o.status === "refused").map((o) => ({ at: o.at, reasons: o.reasons })),
    ...standalone.filter((x) => inWindow(x.at)),
  ];
  const attempts = orders.filter((o) => inWindow(o.at) && o.status !== "declined").length + standalone.filter((x) => inWindow(x.at)).length;
  if (refusals.length < policy.minRefusals || attempts === 0 || refusals.length / attempts < policy.rate) return undefined;
  const counts = new Map<string, number>();
  for (const r of refusals) for (const reason of new Set(r.reasons.length ? r.reasons : ["refused"])) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return {
    refused: refusals.length,
    attempts,
    windowMinutes: policy.windowMinutes,
    reasons: [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 3),
    since: refusals.map((r) => r.at).sort()[0],
  };
}

const big = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : 0n);
const strs = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

export function ownerSnapshot(entries: readonly LedgerEntry[], signed: SignedMandate, now = new Date(), alertPolicy: RefusalAlertPolicy = DEFAULT_REFUSAL_ALERT): OwnerSnapshot {
  const m = signed.mandate;
  const day = utcDay(now);
  const orders = new Map<string, OwnerOrder>();
  const standalone: OwnerSnapshot["standalone"] = [];
  const otherRefusals: OwnerSnapshot["standalone"] = [];
  let spent = 0n;
  let refunded = 0n;
  let reserved = 0n;
  let subSpent = 0n;
  let largest = 0n;
  let allSpent = 0n;
  // The total limit counts what was paid out under THIS mandate (a re-signed one starts from zero), refunds not
  // deducted: the same figure Moss and the merchant's spend proof use.
  const hash = mandateHash(m);
  const underThis = new Set<string>();
  let allRefunded = 0n;

  const order = (e: LedgerEntry) => {
    let o = orders.get(e.orderId!);
    if (!o) orders.set(e.orderId!, (o = { orderId: e.orderId!, at: e.ts, last: e.ts, status: "waiting", merchant: {}, categories: [], reasons: [] }));
    return o;
  };

  for (const e of entries) {
    const d = e.data;
    // Negotiation rounds belong to quotes that were replaced; the order that came of them says what was saved.
    if (e.type === "negotiation") continue;
    if (e.type === "delegation") {
      const until = typeof d.until === "string" ? utcDay(new Date(d.until)) : "";
      if (utcDay(new Date(e.ts)) <= day && day <= until) reserved += big(d.daily);
      continue;
    }
    if (!e.orderId) {
      if (e.type === "mandate_check" && d.decision === "deny") standalone.push({ at: e.ts, reasons: strs(d.reasons) });
      // An invoice the agent tried to pay (never an order): refused, it still counts towards the refusal alert.
      if (e.type === "agent_action" && d.tool === "pay_invoice" && strs(d.refused).length) otherRefusals.push({ at: e.ts, reasons: strs(d.refused) });
      continue;
    }
    const o = order(e);
    o.last = e.ts;
    switch (e.type) {
      case "request":
        o.merchant.badge = String(d.merchant ?? "");
        o.total = String(d.total ?? "");
        o.asset = String(d.asset ?? "");
        o.categories = strs(d.categories);
        if (typeof d.delegated === "number" && d.delegated > 0) o.delegated = d.delegated;
        if (d.bonded === true) o.bond ??= { issues: [] };
        if (d.metered === true) o.metered = true;
        if (typeof d.negotiatedFrom === "string") o.negotiatedFrom = d.negotiatedFrom;
        if (typeof d.via === "string" && d.via) o.askedBy = d.via;
        break;
      case "counterparty_check": {
        const company = d.company as { ok?: boolean; legalName?: string; legalCountry?: string } | undefined;
        Object.assign(o.merchant, {
          brand: d.brand as string | undefined,
          domain: d.domain as string | undefined,
          verified: d.ok === true,
          business: d.business === true,
          legalName: company?.ok ? company.legalName : undefined,
          legalCountry: company?.ok ? company.legalCountry : undefined,
          track: (() => {
            const t = d.trackRecord as { ordersPaid?: number; complaints?: number; disputes?: number; arbiterForBuyer?: number; witnessed?: boolean; issues?: string[] } | undefined;
            return t && typeof t.ordersPaid === "number" && !t.issues?.length ? { ordersPaid: t.ordersPaid, complaints: t.complaints ?? 0, disputes: t.disputes ?? 0, arbiterForBuyer: t.arbiterForBuyer ?? 0, witnessed: t.witnessed === true } : undefined;
          })(),
        });
        if (Array.isArray(d.issues) && d.issues.length) o.reasons.push(...strs(d.issues));
        break;
      }
      case "mandate_check":
        if (d.mandate === hash && e.orderId) underThis.add(e.orderId);
        if (d.decision === "deny") {
          o.status = "refused";
          o.reasons.push(...strs(d.reasons));
        }
        break;
      case "consent_requested":
        o.approval = { reasons: strs(d.reasons) };
        break;
      case "consent_result":
        o.approval = { ...(o.approval ?? { reasons: [] }), approved: d.approved === true, method: d.method as string | undefined, ...(Array.isArray(d.approvers) && d.approvers.length > 1 ? { approvers: new Set(d.approvers).size } : {}), ...(d.verifiedPerson === true ? { verifiedPerson: true } : {}) };
        if (d.approved !== true) o.status = "declined";
        break;
      case "payment_rejected": {
        const rs = strs(d.reasons);
        // Only after the payment was sent: the answer was lost, so it may have been paid. Never "refused, 0.00".
        if (rs.some((r) => r === "payment_outcome_unknown" || /^status_5\d\d$/.test(r))) (o.status = "waiting"), (o.unconfirmed = true);
        else o.status = "refused";
        o.reasons.push(...rs);
        break;
      }
      case "payment_settled":
        o.status = "paid";
        o.paymentTx = String(d.txHash ?? "");
        if (d.held === true) o.hold = { held: String(d.amount ?? ""), lockId: d.lockId as string | undefined, ...(o.metered ? { metered: true } : {}) };
        if (d.asset === m.asset && e.orderId && underThis.has(e.orderId)) allSpent += big(d.amount);
        if (utcDay(new Date(e.ts)) === day && d.asset === m.asset) {
          spent += big(d.amount);
          if (big(d.amount) > largest) largest = big(d.amount);
          if (o.delegated) subSpent += big(d.amount);
        }
        break;
      case "delivery":
        if (typeof d.receiptHash === "string" && /^[0-9a-f]{64}$/.test(d.receiptHash)) {
          const at = (d.settle as { merchantUrl?: unknown } | undefined)?.merchantUrl;
          o.receipt = { hash: d.receiptHash, ...(typeof at === "string" ? { merchantUrl: at } : {}) };
        }
        break;
      case "clearing": {
        if (o.hold && d.event === "captured") Object.assign(o.hold, { captured: String(d.captured ?? ""), captureTx: d.captureTx as string | undefined, failed: strs(d.failed) });
        if (o.hold && d.event === "capture_acknowledged" && typeof d.released === "string") {
          o.hold.released = d.released;
          allRefunded += big(d.released);
          if (utcDay(new Date(e.ts)) === day) refunded += big(d.released);
        }
        if (o.hold && d.event === "capture_refused") o.hold.refused = strs(d.issues);
        if (d.event === "bond_checked") o.bond = { ok: d.ok === true, issues: strs(d.issues), lockId: d.lockId as string | undefined };
        if (d.state === "shortfall") o.refund = { amount: String(d.refund ?? ""), failed: strs(d.failed) };
        if (d.state === "refunded") {
          o.status = "refunded";
          o.refund = { ...(o.refund ?? {}), tx: d.refundTx as string | undefined };
          allRefunded += big(o.refund.amount);
          if (utcDay(new Date(e.ts)) === day) refunded += big(o.refund.amount);
        }
        break;
      }
    }
  }
  for (const o of orders.values()) {
    o.reasons = [...new Set(o.reasons)];
    if (o.status === "waiting" && now.getTime() - Date.parse(o.last) > ABANDONED_AFTER_MS) o.status = "not_completed";
  }

  const daily = big(m.dailyLimit);
  const net = spent > refunded ? spent - refunded : 0n;
  const head = entries.at(-1)?.hash;
  return {
    agent: m.agent,
    owner: m.owner,
    mandateHash: mandateHash(m),
    limits: {
      asset: m.asset,
      perPayment: m.perPaymentLimit,
      daily: m.dailyLimit,
      hard: m.hardLimit,
      perHour: m.maxPaymentsPerHour,
      splitWindowMinutes: m.splitWindowMinutes,
      approvals: m.approvals ? { approvers: m.approvals.approvers.length, tiers: m.approvals.tiers } : undefined,
      validFrom: m.validFrom,
      validUntil: m.validUntil,
      blocked: m.blockedCategories,
      askFirst: m.consentCategories,
      allowed: m.allowedCategories,
      verifiedBusinessesOnly: m.merchantPolicy.requireBusinessOwner,
    },
    credential: { registry: m.credential?.registry, holderKey: m.credential?.holderKey },
    // Sub-agents spend inside their reserved slices, so the slice (not their spending) counts against the day.
    today: (() => {
      const used = net - (subSpent < net ? subSpent : net) + reserved;
      return { day, spent: spent.toString(), refunded: refunded.toString(), remaining: (daily > used ? daily - used : 0n).toString(), largest: largest.toString(), ...(reserved ? { reserved: reserved.toString() } : {}) };
    })(),
    lifetime: { spent: allSpent.toString(), refunded: allRefunded.toString() },
    orders: [...orders.values()].sort((a, b) => (a.at < b.at ? 1 : -1)),
    ...(() => {
      const alert = refusalAlert([...orders.values()], [...standalone, ...otherRefusals], now, alertPolicy);
      return alert ? { alert } : {};
    })(),
    standalone: standalone.reverse(),
    ledger: { entries: entries.length, head },
  };
}
