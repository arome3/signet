import type { SignetBuyer } from "../buyer/agent.js";
import { money, reasonWords } from "../owner/words.js";

/** What the owner can ask the agent to do from the owner page; each shows one part of Signet. */
export const TASKS = [
  { id: "groceries", label: "Buy bread and milk", detail: "Inside your limits: paid without asking you" },
  { id: "eggs7", label: "Buy 7 boxes of eggs", detail: "Over the per-payment limit: asks you first" },
  { id: "wine", label: "Buy a bottle of wine", detail: "Age-restricted: asks you to prove you are 18+" },
  { id: "cigarettes", label: "Buy cigarettes", detail: "A category you blocked: refused" },
  { id: "short", label: "Buy 2 boxes of eggs (1 arrives)", detail: "Short delivery: you approve a refund request" },
  { id: "compare", label: "Compare prices (pays PriceCheck per use)", detail: "Agent to agent, metered: Moss holds up to 5 comparisons, uses 2, and pays only for those" },
  { id: "pod", label: "Order 2 veg boxes from FarmBox (1 arrives)", detail: "Pay on delivery: the money is held in a lock, and Moss pays only for what arrives" },
  { id: "bargain", label: "Buy a fruit basket at MarketStall (Moss bargains)", detail: "Negotiation in code: up to 3 signed counter-offers, never above the first price" },
  { id: "hire", label: "Hire a sub-agent for groceries", detail: "Delegation: Moss hands Scout 15 a day, set aside on chain from your 50; Scout shops" },
  { id: "external", label: "Let your external agent buy bread", detail: "An agent that is an Ethereum key, bound to your account in CIS-8, pays under your mandate" },
] as const;

export type TaskId = (typeof TASKS)[number]["id"];

const ITEMS: Record<TaskId, { sku: string; qty: number }[]> = {
  groceries: [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }],
  eggs7: [{ sku: "eggs", qty: 7 }],
  wine: [{ sku: "wine", qty: 1 }],
  cigarettes: [{ sku: "cigarettes", qty: 1 }],
  short: [{ sku: "eggs", qty: 2 }],
  compare: [{ sku: "compare", qty: 5 }],
  pod: [{ sku: "vegbox", qty: 2 }],
  bargain: [{ sku: "basket", qty: 1 }],
  hire: [],
  external: [],
};

/**
 * Runs one task end to end: the purchase (merchant checks, mandate, owner approval when needed, payment,
 * receipt), then the agent checks the delivery and, if it is short, asks the owner to approve a refund
 * request. `shortNext` makes the demo merchant hand over one unit fewer for the "short" task only.
 * Returns one plain sentence for the owner's activity feed.
 */
export async function runTask(buyer: SignetBuyer, merchantUrl: string, id: string, demo: { shortNext(on: boolean): void; decimals?: number; dataAgentUrl?: string; podShopUrl?: string; stallUrl?: string; hire?: () => Promise<string>; external?: () => Promise<string> }): Promise<string> {
  const items = ITEMS[id as TaskId];
  if (!items) throw new Error(`unknown task ${id}`);
  if (id === "compare") {
    if (!demo.dataAgentUrl) throw new Error("no data agent here");
    const o = await buyer.purchase(demo.dataAgentUrl, items);
    if (o.status !== "paid") return `Refused: ${o.reasons.map(reasonWords).join(", ")}.`;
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
  if (id === "bargain") {
    if (!demo.stallUrl) throw new Error("no market stall here");
    const o = await buyer.purchase(demo.stallUrl, items);
    if (o.status !== "paid") return `Refused: ${o.reasons.map(reasonWords).join(", ")}.`;
    const m = (a: string) => money(a, demo.decimals ?? 6, o.receipt.asset);
    return `MarketStall asked 16.00 USDR; Moss bargained with signed counter-offers and paid ${m(o.receipt.paid)}.`;
  }
  if (id === "short" || id === "pod") demo.shortNext(true);
  try {
    if (id === "pod" && !demo.podShopUrl) throw new Error("no pay-on-delivery shop here");
    const o = await buyer.purchase(id === "pod" ? demo.podShopUrl! : merchantUrl, items);
    if (o.status !== "paid") return `Refused: ${o.reasons.map(reasonWords).join(", ")}.`;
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
