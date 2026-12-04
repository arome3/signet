import { afterEach, describe, expect, it } from "vitest";
import { complaintHash, deliveryShortfall, finality, refundMemo, type ClearingRecord, type Complaint, type Resolution } from "../src/core/clearing.js";
import { hashOf } from "../src/core/canonical.js";
import type { Order } from "../src/core/protocol.js";
import { signAs } from "../src/core/signing.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

const order: Order = {
  id: "ord_1",
  merchant: "Shop",
  lines: [
    { sku: "eggs", name: "Eggs", qty: 2, unitPrice: "3200000", category: "groceries" },
    { sku: "wine", name: "Rioja", qty: 1, unitPrice: "12000000", category: "alcohol" },
  ],
  total: "18400000",
  asset: "USDR",
  categories: ["groceries", "alcohol"],
  createdAt: "2026-11-16T10:00:00Z",
};
const note = (lines: { sku: string; qty: number }[]) => ({ v: 1 as const, orderId: order.id, orderHash: hashOf(order), lines, deliveredAt: "2026-11-16T10:05:00Z" });

describe("delivery checked against the order", () => {
  it("accepts a full delivery", () => {
    expect(deliveryShortfall(order, note([{ sku: "eggs", qty: 2 }, { sku: "wine", qty: 1 }]))).toEqual({ failed: [], refund: 0n });
  });
  it("prices what is missing and flags what was not ordered (wrong vintage)", () => {
    expect(deliveryShortfall(order, note([{ sku: "eggs", qty: 1 }, { sku: "wine-2019", qty: 1 }]))).toEqual({ failed: ["missing:eggs:1", "missing:wine:1", "unexpected:wine-2019:1"], refund: 15_200_000n });
  });
  it("refuses a note for another order", () => {
    expect(deliveryShortfall(order, { ...note([{ sku: "eggs", qty: 2 }, { sku: "wine", qty: 1 }]), orderHash: "00" }).failed).toEqual(["note_not_for_this_order"]);
  });
  it("binds complaints to their own hash and refunds to a memo", () => {
    const c: Complaint = { v: 1, orderId: "o", orderHash: "h", failed: ["missing:eggs:1"], refund: "1", asset: "USDR", evidence: [], filedAt: "t" };
    expect(complaintHash(c)).not.toBe("h");
    expect(refundMemo("ab".repeat(32))).toBe("signet-refund:" + "ab".repeat(32));
  });
  it("is provisional until the appeal window passes", () => {
    const r = { provisionalUntil: "2026-11-16T10:10:00Z" } as ClearingRecord;
    expect(finality(r, new Date("2026-11-16T10:09:59Z"))).toBe("provisional");
    expect(finality(r, new Date("2026-11-16T10:10:00Z"))).toBe("final");
  });
});

describe("clearing end to end (mock chain)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("short delivery: complaint approved by the owner, refund on chain with the order's memo, then final", async () => {
    s = await buildMockScenario({ walletProofs: true, clearing: { shortDeliver: ["eggs"], appealSeconds: 0 } });
    const before = s.world.balance(s.kitAccount.address, "USDR");
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    expect(o.status).toBe("paid");
    const d = await s.kit.settleDelivery((o as { receipt: { orderId: string } }).receipt.orderId);
    expect(d).toMatchObject({ status: "refunded", failed: ["missing:eggs:1"], refund: "3200000" });
    const res = d.record!.resolution!.resolution;
    expect(s.world.transfers.get(res.refundTx!)).toMatchObject({ from: s.shop.address, to: s.kitAccount.address, amount: "3200000", memo: refundMemo(res.orderHash) });
    expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before - 6_400_000n + 3_200_000n);
    expect(d.record!.history.map((h) => h.state)).toEqual(["captured", "delivered", "disputed", "refunded"]);
    expect(d.record!.finality).toBe("final");
    // The same complaint cannot be paid twice.
    const again = await s.kit.settleDelivery(d.record!.orderId);
    expect(again.status).toBe("complaint_refused");
    expect(again.reasons).toContain("complaint_not_open:refunded");
  });

  it("a full delivery needs no complaint", async () => {
    s = await buildMockScenario({ clearing: {} });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    expect((await s.kit.settleDelivery((o as { receipt: { orderId: string } }).receipt.orderId)).status).toBe("delivered");
  });

  it("a complaint the merchant's own note does not support goes to the arbiter, whose signed ruling settles it", async () => {
    s = await buildMockScenario({ clearing: {} }); // delivered in full
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }])) as { status: string; receipt: { orderId: string; orderHash: string } };
    expect(o.status).toBe("paid");
    const rec = (await (await fetch(new URL(`/orders/${o.receipt.orderId}/clearing`, s.shopUrl))).json()) as ClearingRecord;
    // Ada says the bottle arrived broken; the merchant's note says delivered in full, so it contests.
    const complaint: Complaint = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, failed: ["condition:broken"], refund: "12000000", asset: "USDR", evidence: ["ab".repeat(32)], filedAt: new Date().toISOString() };
    const { AutoConsent } = await import("../src/core/consent.js");
    const approval = await new AutoConsent(true, s.world.prover(s.ada.address)).request({ orderId: rec.orderId, orderHash: complaintHash(complaint), agent: s.kitBadge, owner: s.ada.address, merchantBadge: s.shopBadge, amount: 12_000_000n, asset: "USDR", summary: "broken", reasons: [] });
    const post = (path: string, body: unknown) => fetch(new URL(path, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const disputed = (await (await post(`/orders/${rec.orderId}/complaint`, { complaint, approval })).json()) as ClearingRecord;
    expect(disputed.state).toBe("disputed");

    const ruling: Resolution = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, complaintHash: complaintHash(complaint), outcome: "refunded", refund: "6000000", by: "arbiter", reason: "photo shows breakage; half refund", decidedAt: new Date().toISOString() };
    // A ruling signed by anyone but the arbiter is refused.
    const forged = await post(`/orders/${rec.orderId}/ruling`, { resolution: ruling, signature: await signAs(s.world.prover(s.ada.address), "signet-resolution", ruling) });
    expect(forged.status).toBe(403);
    const ok = (await (await post(`/orders/${rec.orderId}/ruling`, { resolution: ruling, signature: await signAs(s.world.prover(s.arbiter.address), "signet-resolution", ruling) })).json()) as ClearingRecord;
    expect(ok.state).toBe("refunded");
    expect(s.world.transfers.get(ok.history.at(-1)!.ref!)?.amount).toBe("6000000");
  });

  it("refuses a complaint without the owner's approval, or reusing the payment's approval", async () => {
    s = await buildMockScenario({ clearing: { shortDeliver: ["eggs"] } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])) as { receipt: { orderId: string } };
    const rec = (await (await fetch(new URL(`/orders/${o.receipt.orderId}/clearing`, s.shopUrl))).json()) as ClearingRecord;
    const complaint: Complaint = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, failed: ["missing:eggs:1"], refund: "3200000", asset: "USDR", evidence: [], filedAt: new Date().toISOString() };
    const post = (body: unknown) => fetch(new URL(`/orders/${rec.orderId}/complaint`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(((await (await post({ complaint })).json()) as { reasons: string[] }).reasons).toContain("complaint_approval_required");
    const { AutoConsent } = await import("../src/core/consent.js");
    // An approval bound to the order (as a payment approval is) does not authorise a complaint.
    const wrong = await new AutoConsent(true, s.world.prover(s.ada.address)).request({ orderId: rec.orderId, orderHash: rec.orderHash, agent: s.kitBadge, owner: s.ada.address, merchantBadge: s.shopBadge, amount: 3_200_000n, asset: "USDR", summary: "x", reasons: [] });
    expect(((await (await post({ complaint, approval: wrong })).json()) as { reasons: string[] }).reasons).toContain("complaint_approval_bad_signature");
  });
});
