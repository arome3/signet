import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchReceiptProof } from "../src/buyer/agent.js";
import { anchorPending } from "../src/core/anchor.js";
import { buildEvidencePack, evidenceMarkdown, RETENTION_MONTHS } from "../src/core/evidence.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

describe("EU AI Act evidence pack (voluntary, Art. 12, 14, 26)", () => {
  let s: Scenario;
  let paidId: string;
  let refusedId: string;
  beforeAll(async () => {
    s = await buildMockScenario({ credential: true, witness: true, clearing: { shortDeliver: ["eggs"] } });
    const paid = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    paidId = (paid as { receipt: { orderId: string } }).receipt.orderId;
    await s.kit.settleDelivery(paidId);
    await s.kit.purchase(s.shopUrl, [{ sku: "cigarettes", qty: 1 }]);
    refusedId = s.kitLedger.all.filter((e) => e.type === "mandate_check" && e.data.decision === "deny").at(-1)!.orderId!;
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);
    await anchorPending(s.kitLedger, s.world.anchorSink(s.kitAccount.address), s.kitBadge);
  });
  afterAll(() => s.close());

  it("for a paid and refunded order: who authorised, what moved, clearing, and how to check it", async () => {
    const proof = await fetchReceiptProof(s.shopUrl, paidId);
    const clearing = await (await fetch(new URL(`/orders/${paidId}/clearing`, s.shopUrl))).json();
    const now = new Date("2026-11-16T12:00:00Z");
    const p = buildEvidencePack(s.kitLedger, paidId, { mandate: s.signedMandate, receiptProof: proof, clearing, checkpoint: s.shopLog?.latest?.note, now });
    expect(p.retainUntil).toBe("2027-05-16T12:00:00.000Z");
    expect(RETENTION_MONTHS).toBeGreaterThanOrEqual(6);
    expect(p.authorisation.credential?.holderKey).toBe(s.credential!.holder.publicKey);
    expect(p.money?.amount).toBe("6400000");
    expect(p.clearing?.history.map((h) => h.state)).toEqual(["captured", "delivered", "disputed", "refunded"]);
    expect(p.verification).toMatchObject({ ledgerIntact: true, receipt: { orderHash: proof!.receipt.orderHash } });
    expect(p.verification.checkpoint).toMatch(/^freshmart\.example\/signet-log\n\d+\n/);
    expect(p.articles.map((a) => a.article)).toEqual(["12(1)", "12(2)(a)", "12(2)(b)-(c)", "14(4)(a),(c)", "14(4)(d)", "14(4)(e)", "26(6), 19"]);
    expect(p.framing).toMatch(/Voluntary/);
    const md = evidenceMarkdown(p);
    expect(md).toMatch(/captured -> delivered -> disputed -> refunded/);
    expect(md).toMatch(/\| 14\(4\)\(e\) \|/);
  });

  it("for a refused order: the refusal with its reason, nothing moved", () => {
    const p = buildEvidencePack(s.kitLedger, refusedId, { mandate: s.signedMandate });
    expect(p.money).toBeUndefined();
    expect(JSON.stringify(p.refusals)).toMatch(/category_blocked:tobacco/);
    expect(evidenceMarkdown(p)).toMatch(/Nothing: the payment was refused/);
  });

  it("carries no personal data: only public ledger summaries and commitments", () => {
    const p = buildEvidencePack(s.kitLedger, paidId, { mandate: s.signedMandate });
    const text = JSON.stringify(p);
    expect(text).not.toMatch(/1995-04-12|19950412/); // Ada's date of birth never appears
    expect(text).not.toMatch(/"lines":/); // order lines stay in the private record
  });
});
