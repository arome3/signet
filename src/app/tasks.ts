import type { SignetBuyer } from "../buyer/agent.js";
import { money, reasonWords } from "../owner/words.js";

/** What the owner can ask the agent to do from the owner page; each shows one part of Signet. */
export const TASKS = [
  { id: "groceries", label: "Buy bread and milk", detail: "Inside your limits: paid without asking you" },
  { id: "eggs7", label: "Buy 7 boxes of eggs", detail: "Over the per-payment limit: asks you first" },
  { id: "wine", label: "Buy a bottle of wine", detail: "Age-restricted: asks you to prove you are 18+" },
  { id: "cigarettes", label: "Buy cigarettes", detail: "A category you blocked: refused" },
  { id: "short", label: "Buy 2 boxes of eggs (1 arrives)", detail: "Short delivery: you approve a refund request" },
  { id: "compare", label: "Compare prices (pays PriceCheck)", detail: "Agent to agent: Kit pays a data agent per call and gets signed data" },
] as const;

export type TaskId = (typeof TASKS)[number]["id"];

const ITEMS: Record<TaskId, { sku: string; qty: number }[]> = {
  groceries: [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }],
  eggs7: [{ sku: "eggs", qty: 7 }],
  wine: [{ sku: "wine", qty: 1 }],
  cigarettes: [{ sku: "cigarettes", qty: 1 }],
  short: [{ sku: "eggs", qty: 2 }],
  compare: [{ sku: "compare", qty: 1 }],
};

/**
 * Runs one task end to end: the purchase (merchant checks, mandate, owner approval when needed, payment,
 * receipt), then the agent checks the delivery and, if it is short, asks the owner to approve a refund
 * request. `shortNext` makes the demo merchant hand over one unit fewer for the "short" task only.
 * Returns one plain sentence for the owner's activity feed.
 */
export async function runTask(buyer: SignetBuyer, merchantUrl: string, id: string, demo: { shortNext(on: boolean): void; decimals?: number; dataAgentUrl?: string }): Promise<string> {
  const items = ITEMS[id as TaskId];
  if (!items) throw new Error(`unknown task ${id}`);
  if (id === "compare") {
    if (!demo.dataAgentUrl) throw new Error("no data agent here");
    const o = await buyer.purchase(demo.dataAgentUrl, items);
    if (o.status !== "paid") return `Refused: ${o.reasons.map(reasonWords).join(", ")}.`;
    const quotes = (o.content as { quotes?: unknown[] } | undefined)?.quotes;
    return `Paid PriceCheck ${money(o.receipt.paid, demo.decimals ?? 6, o.receipt.asset)} for a price comparison${quotes ? ` (${quotes.length} prices, signed by PriceCheck)` : ", but its data did not verify"}.`;
  }
  if (id === "short") demo.shortNext(true);
  try {
    const o = await buyer.purchase(merchantUrl, items);
    if (o.status !== "paid") return `Refused: ${o.reasons.map(reasonWords).join(", ")}.`;
    const paid = `Paid ${money(o.receipt.paid, demo.decimals ?? 6, o.receipt.asset)}`;
    const d = await buyer.settleDelivery(o.receipt.orderId);
    if (d.status === "refunded") return `${paid}. Delivery was short; the merchant refunded ${money(d.refund ?? "0", demo.decimals ?? 6, o.receipt.asset)}.`;
    if (d.status === "complaint_not_approved") return `${paid}. Delivery was short; you did not approve a refund request.`;
    if (d.status === "disputed") return `${paid}. Delivery was short; the merchant disputes it, so it goes to the arbiter.`;
    if (d.status === "delivered") return `${paid}. Delivered as promised.`;
    return `${paid}. Delivery: ${d.status.replace(/_/g, " ")}.`;
  } finally {
    demo.shortNext(false);
  }
}
