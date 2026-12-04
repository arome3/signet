import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, MARKET_STALL, METERED_DATA_AGENT, USDR, type Scenario } from "../demo/scenario.js";
import { buildEvidencePack, evidenceMarkdown } from "../src/core/evidence.js";

/** The evidence pack tells each new kind of order truthfully: held and captured, metered, negotiated. */
describe("evidence pack for the newer flows", () => {
  let s: Scenario;
  afterEach(() => s?.close());
  const pack = (id: string) => buildEvidencePack(s.kitLedger, id, { mandate: s.signedMandate });

  it("pay on delivery: held, captured for what arrived, the rest released", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true, shortDeliver: ["eggs"] } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])) as { receipt: { orderId: string } };
    expect(pack(o.receipt.orderId).hold).toMatchObject({ held: USDR(6.4).toString() });
    expect(pack(o.receipt.orderId).hold?.captured).toBeUndefined();
    await s.kit.settleDelivery(o.receipt.orderId);
    const p = pack(o.receipt.orderId);
    expect(p.hold).toMatchObject({ held: USDR(6.4).toString(), captured: USDR(3.2).toString(), released: USDR(3.2).toString() });
    expect(evidenceMarkdown(p)).toMatch(/6\.4 USDR held in lock .*3\.2 USDR captured for what arrived.*3\.2 USDR released back/);
  });

  it("metered: the units used and what they cost", async () => {
    s = await buildMockScenario({ extraShops: [METERED_DATA_AGENT] });
    const o = (await s.kit.purchase(s.extra.pricecheck.url, [{ sku: "compare", qty: 5 }])) as { receipt: { orderId: string } };
    await s.kit.use(o.receipt.orderId);
    await s.kit.use(o.receipt.orderId);
    await s.kit.closeSession(o.receipt.orderId);
    const p = pack(o.receipt.orderId);
    expect(p.hold).toMatchObject({ metered: true, used: 2, captured: USDR(0.1).toString() });
    expect(evidenceMarkdown(p)).toMatch(/captured for 2 units used/);
  });

  it("negotiated: asked, agreed, and every signed round", async () => {
    s = await buildMockScenario({ extraShops: [MARKET_STALL], negotiation: { openingBps: 8500 } });
    const o = (await s.kit.purchase(s.extra.stall.url, [{ sku: "basket", qty: 1 }])) as { receipt: { orderId: string; paid: string } };
    const p = pack(o.receipt.orderId);
    expect(p.negotiation).toMatchObject({ asked: USDR(16).toString(), agreed: o.receipt.paid });
    expect(p.negotiation!.rounds.length).toBeGreaterThanOrEqual(1);
    expect(evidenceMarkdown(p)).toMatch(/Negotiated: 16 USDR asked, [\d.]+ USDR agreed in \d signed round/);
  });
});
