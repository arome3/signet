import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, DATA_AGENT, type Scenario } from "../demo/scenario.js";
import { decodeHeader, encodeHeader } from "../src/core/challenge.js";
import { H, type DigitalDelivery } from "../src/core/protocol.js";

/**
 * Agent-to-agent commerce: Kit pays PriceCheck, a badge-verified data agent owned by a business, per call
 * over x402, under Ada's mandate, and receives the data signed by PriceCheck.
 */
const PRICECHECK = DATA_AGENT;

describe("agent-to-agent commerce", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("Kit pays the data agent per call and gets the data, signed", async () => {
    s = await buildMockScenario({ extraShops: [PRICECHECK] });
    const o = await s.kit.purchase(s.extra.pricecheck.url, [{ sku: "compare", qty: 1 }]);
    expect(o.status).toBe("paid");
    if (o.status !== "paid") return;
    expect(o.receipt.paid).toBe("50000");
    expect(o.content).toMatchObject({ cheapest: "FreshMart" });
    const delivery = s.kitLedger.all.find((e) => e.type === "delivery" && e.orderId === o.receipt.orderId);
    expect(delivery?.data.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("data altered on the way is not accepted as the merchant's", async () => {
    // Someone between the agents rewrites the delivered data (the money has moved; the evidence must say so).
    const tamper: typeof fetch = async (input, init) => {
      const r = await fetch(input, init);
      const h = r.headers.get(H.content);
      if (!h) return r;
      const d = decodeHeader<DigitalDelivery>(h)!;
      const headers = new Headers(r.headers);
      headers.set(H.content, encodeHeader({ ...d, content: { ...(d.content as object), cheapest: "EvilMart" } }));
      return new Response(await r.text(), { status: r.status, headers });
    };
    s = await buildMockScenario({ extraShops: [PRICECHECK], kitFetch: tamper });
    const o = await s.kit.purchase(s.extra.pricecheck.url, [{ sku: "compare", qty: 1 }]);
    expect(o.status).toBe("paid");
    if (o.status !== "paid") return;
    expect(o.content).toBeUndefined();
    const delivery = s.kitLedger.all.find((e) => e.type === "delivery" && e.orderId === o.receipt.orderId);
    expect(delivery?.data.receiptIssues).toContain("content_bad_signature");
  });

  it("a runaway loop of tiny paid calls meets the owner at the velocity limit", async () => {
    s = await buildMockScenario({ extraShops: [PRICECHECK], spendProof: true, mandate: { maxPaymentsPerHour: 3 }, approve: false });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await s.kit.purchase(s.extra.pricecheck.url, [{ sku: "compare", qty: 1 }])).status);
    expect(statuses).toEqual(["paid", "paid", "paid", "denied", "denied"]);
  });
});
