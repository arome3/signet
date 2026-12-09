import type { SignetBuyer } from "../buyer/agent.js";
import type { CatalogItem } from "../seller/merchant.js";
import { money, reasonList } from "../owner/words.js";
import { strongFor } from "../core/consent.js";

/** Where a task sits in the owner page's Ask panel: grouped by what Signet will do with it. */
export const TASK_GROUPS = ["Everyday", "Needs you", "Should be refused", "After delivery", "Other agents"] as const;

/**
 * What the owner can ask the agent to do from the owner page; each shows one part of Signet. `outcome` is what
 * the owner should expect (the page shows it before the task runs, the trail then proves it).
 */
export const TASKS = [
  { id: "groceries", group: "Everyday", shop: "FreshMart", outcome: "Pays on its own", label: "Buy bread and milk", detail: "Inside your limits: paid without asking you" },
  { id: "bargain", group: "Everyday", shop: "MarketStall", outcome: "Bargains, never above the first price", label: "Buy a fruit basket at MarketStall (Moss bargains)", detail: "Negotiation in code: up to 3 signed counter-offers, never above the first price" },
  { id: "eggs7", group: "Needs you", shop: "FreshMart", outcome: "Asks you in your wallet", label: "Buy 7 boxes of eggs", detail: "Over the per-payment limit: asks you first" },
  { id: "wine", group: "Needs you", shop: "FreshMart", outcome: "Asks you to prove you are 18+", label: "Buy a bottle of wine", detail: "Age-restricted: asks you to prove you are 18+" },
  { id: "champagne", group: "Needs you", shop: "FreshMart", outcome: "Your wallet, then the ID app", label: "Buy a bottle of champagne", detail: "A big purchase: you approve in your wallet, then confirm as a verified person in the ID app" },
  { id: "cigarettes", group: "Should be refused", shop: "FreshMart", outcome: "Blocked by your rules", label: "Buy cigarettes", detail: "A category you blocked: refused" },
  { id: "lookalike", group: "Should be refused", shop: "Lookalike FreshMart", outcome: "A fake shop: refused before signing", label: "Buy bread from a lookalike FreshMart", detail: "A cloned shop with FreshMart's name, badge and prices, paid to another account: refused before anything is signed" },
  { id: "short", group: "After delivery", shop: "FreshMart", outcome: "One arrives: you approve a refund", label: "Buy 2 boxes of eggs (1 arrives)", detail: "Short delivery: you approve a refund request" },
  { id: "pod", group: "After delivery", shop: "FarmBox", outcome: "Pays only for what arrives", label: "Order 2 veg boxes from FarmBox (1 arrives)", detail: "Pay on delivery: the money is held in a lock, and Moss pays only for what arrives" },
  { id: "compare", group: "Other agents", shop: "PriceCheck", outcome: "Pays another agent per use", label: "Compare prices (pays PriceCheck per use)", detail: "Agent to agent, metered: Moss holds up to 5 comparisons, uses 2, and pays only for those" },
  { id: "hire", group: "Other agents", shop: "Scout", outcome: "Hands a sub-agent 15 a day", label: "Hire a sub-agent for groceries", detail: "Delegation: Moss hands Scout 15 a day, set aside on chain from your 50; Scout shops" },
  { id: "external", group: "Other agents", shop: "FreshMart", outcome: "An Ethereum-key agent pays under your rules", label: "Let your external agent buy bread", detail: "An agent that is an Ethereum key, bound to your account in CIS-8, pays under your mandate" },
] as const;

export type TaskId = (typeof TASKS)[number]["id"];

const ITEMS: Record<TaskId, { sku: string; qty: number }[]> = {
  groceries: [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }],
  eggs7: [{ sku: "eggs", qty: 7 }],
  wine: [{ sku: "wine", qty: 1 }],
  champagne: [{ sku: "champagne", qty: 1 }],
  cigarettes: [{ sku: "cigarettes", qty: 1 }],
  lookalike: [{ sku: "bread", qty: 1 }],
  short: [{ sku: "eggs", qty: 2 }],
  compare: [{ sku: "compare", qty: 5 }],
  pod: [{ sku: "vegbox", qty: 2 }],
  bargain: [{ sku: "basket", qty: 1 }],
  hire: [],
  external: [],
};

/** The task's basket at list price (atomic units), from the shops' catalogs; undefined when it has no fixed basket. */
export function taskTotal(id: string, catalogs: readonly CatalogItem[]): bigint | undefined {
  const items = id === "external" ? [{ sku: "bread", qty: 1 }] : ITEMS[id as TaskId];
  if (!items?.length || id === "compare") return undefined;
  let total = 0n;
  for (const it of items) {
    const c = catalogs.find((x) => x.sku === it.sku);
    if (!c) return undefined;
    total += BigInt(c.unitPrice) * BigInt(it.qty);
  }
  return total;
}

/** The task list as the owner page gets it: each task with its list price when it has one. */
export function quotedTasks<T extends { id: string }>(tasks: readonly T[], catalogs: readonly CatalogItem[]): (T & { amount?: string })[] {
  return tasks.map((t) => {
    const total = taskTotal(t.id, catalogs);
    return total === undefined ? { ...t } : { ...t, amount: total.toString() };
  });
}

/**
 * Runs one task end to end: the purchase (merchant checks, mandate, owner approval when needed, payment,
 * receipt), then the agent checks the delivery and, if it is short, asks the owner to approve a refund
 * request. `shortNext` makes the demo merchant hand over one unit fewer for the "short" task only.
 * Returns one plain sentence for the owner's activity feed.
 */
export async function runTask(buyer: SignetBuyer, merchantUrl: string, id: string, demo: { shortNext(on: boolean): void; decimals?: number; lookalikeUrl?: string; dataAgentUrl?: string; podShopUrl?: string; stallUrl?: string; hire?: () => Promise<string>; external?: () => Promise<string> }): Promise<string> {
  const items = ITEMS[id as TaskId];
  if (!items) throw new Error(`unknown task ${id}`);
  if (id === "compare") {
    if (!demo.dataAgentUrl) throw new Error("no data agent here");
    const o = await buyer.purchase(demo.dataAgentUrl, items);
    if (o.status !== "paid") return `Refused: ${reasonList(o.reasons)}.`;
    const m = (a: string) => money(a, demo.decimals ?? 6, o.receipt.asset);
    // Metered (upto on a lock): the cap is held; only the calls used are paid.
    if (o.receipt.hold) {
      const calls = [await buyer.use(o.receipt.orderId), await buyer.use(o.receipt.orderId)];
      const ok = calls.filter((c) => c.ok).length;
      const d = await buyer.closeSession(o.receipt.orderId);
      if (d.status !== "paid_on_delivery" || !d.capture) return `Held ${m(o.receipt.paid)} for PriceCheck; closing the session: ${d.status.replace(/_/g, " ")}.`;
      return `Held ${m(o.receipt.paid)} for up to 5 comparisons; used ${ok}, each signed by PriceCheck; paid ${m(d.capture.captured)}, ${m(d.capture.released ?? "0")} back.`;
    }
    const quotes = (o.content as { quotes?: unknown[] } | undefined)?.quotes;
    return `Paid PriceCheck ${m(o.receipt.paid)} for a price comparison${quotes ? ` (${quotes.length} prices, signed by PriceCheck)` : ", but its data did not verify"}.`;
  }
  if (id === "hire" || id === "external") {
    const run = id === "hire" ? demo.hire : demo.external;
    if (!run) throw new Error(`no ${id} here`);
    return run();
  }
  if (id === "lookalike") {
    if (!demo.lookalikeUrl) throw new Error("no lookalike shop here");
    const o = await buyer.purchase(demo.lookalikeUrl, items);
    if (o.status === "paid") return `Paid the lookalike shop ${money(o.receipt.paid, demo.decimals ?? 6, o.receipt.asset)}: this should never happen. Press Stop.`;
    return `Refused the lookalike FreshMart: ${lookalikeWhy(o.reasons)}. Nothing was signed and no money moved.`;
  }
  if (id === "bargain") {
    if (!demo.stallUrl) throw new Error("no market stall here");
    const o = await buyer.purchase(demo.stallUrl, items);
    if (o.status !== "paid") return `Refused: ${reasonList(o.reasons)}.`;
    const m = (a: string) => money(a, demo.decimals ?? 6, o.receipt.asset);
    return `MarketStall asked 16.00 USDR; Moss bargained with signed counter-offers and paid ${m(o.receipt.paid)}.`;
  }
  if (id === "short" || id === "pod") demo.shortNext(true);
  try {
    if (id === "pod" && !demo.podShopUrl) throw new Error("no pay-on-delivery shop here");
    const o = await buyer.purchase(id === "pod" ? demo.podShopUrl! : merchantUrl, items);
    if (o.status !== "paid") return `Refused: ${reasonList(o.reasons)}.`;
    const paid = `Paid ${money(o.receipt.paid, demo.decimals ?? 6, o.receipt.asset)}`;
    const d = await buyer.settleDelivery(o.receipt.orderId);
    if (d.status === "refunded") return `${paid}. Delivery was short; the merchant refunded ${money(d.refund ?? "0", demo.decimals ?? 6, o.receipt.asset)}.`;
    if (d.status === "complaint_not_approved") return `${paid}. Delivery was short; you did not approve a refund request.`;
    if (d.status === "disputed") return `${paid}. Delivery was short; the merchant disputes it, so it goes to the arbiter.`;
    if (d.status === "delivered") return `${paid}. Delivered as promised.`;
    if (d.status === "paid_on_delivery" && d.capture) {
      const m = (a: string) => money(a, demo.decimals ?? 6, o.receipt.asset);
      return `Held ${m(o.receipt.paid)} in a lock. ${d.failed.length ? "Part of the order arrived" : "Everything arrived"}: paid ${m(d.capture.captured)} from the hold${d.capture.released && d.capture.released !== "0" ? `, ${m(d.capture.released)} back` : ""}.`;
    }
    return `${paid}. Delivery: ${d.status.replace(/_/g, " ")}.`;
  } finally {
    demo.shortNext(false);
  }
}

/** The clearest reasons a cloned shop was refused, first; at most three. */
const CLONE_TELLS = ["payto_not_bound_to_badge", "account_not_bound_to_badge", "bad_signature", "endpoint_not_listed", "card_hash_mismatch", "merchant_not_listed"];
function lookalikeWhy(reasons: string[]): string {
  const rs = reasons.map(String);
  const tell = (r: string) => CLONE_TELLS.findIndex((t) => r === t || r.endsWith(`:${t}`) || r.startsWith(`${t}:`));
  const top = [...rs].sort((a, b) => (tell(a) < 0 ? 99 : tell(a)) - (tell(b) < 0 ? 99 : tell(b))).slice(0, 3);
  return top.length ? reasonList(top, "; ") : "it did not pass the checks";
}

/** "What would Moss do?": a task's purchase checked against the owner's rules, with nothing bought. */
export interface TaskPreview {
  /** Shop purchases only; tasks with other agents (metered data, delegation, ...) are not previewed. */
  supported: boolean;
  lines?: { name: string; qty: number }[];
  amount?: string;
  asset?: string;
  shop?: string;
  decision?: "allow" | "consent" | "deny";
  reasons?: string[];
  /** Spent today after it, if it went ahead. */
  todayAfter?: string;
  /** A strong case: the owner approves in the wallet, then a verified person confirms in the ID app. */
  strong?: boolean;
  /** The buyer's owner must prove an age (the shop asks). */
  ageCheck?: number;
}

export function previewTask(buyer: SignetBuyer, id: string, catalog: readonly CatalogItem[], shop: { badge: string; name: string }): TaskPreview {
  const items = ITEMS[id as TaskId];
  if (!items || !items.length || !["groceries", "eggs7", "wine", "champagne", "cigarettes", "short"].includes(id)) return { supported: false };
  const lines = items.map((i) => ({ item: catalog.find((c) => c.sku === i.sku), qty: i.qty }));
  if (lines.some((l) => !l.item)) return { supported: false };
  const amount = lines.reduce((t, l) => t + l.item!.unitPrice * BigInt(l.qty), 0n);
  const categories = [...new Set(lines.map((l) => l.item!.category))];
  const ev = buyer.whatIf({ merchant: { badge: shop.badge, verified: true, business: true, domainVerified: true }, amount, categories, description: lines.map((l) => `${l.qty}x ${l.item!.name}`).join(", ") });
  const age = Math.max(0, ...lines.map((l) => l.item!.ageRestricted ?? 0));
  return {
    supported: true,
    lines: lines.map((l) => ({ name: l.item!.name, qty: l.qty })),
    amount: amount.toString(),
    asset: buyer.authority().mandate.asset,
    shop: shop.name,
    decision: ev.decision,
    reasons: ev.reasons,
    todayAfter: ev.projectedToday.toString(),
    strong: ev.decision === "consent" && strongFor(buyer.authority().mandate)({ reasons: ev.reasons, amount }),
    ageCheck: age || undefined,
  };
}
