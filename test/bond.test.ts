import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { bondSpec, checkBond } from "../src/core/bond.js";
import { complaintHash, type ClearingRecord, type Complaint, type Resolution } from "../src/core/clearing.js";
import { AutoConsent } from "../src/core/consent.js";
import { signAs } from "../src/core/signing.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";

/**
 * Refund bonds: FreshMart locks what each buyer paid, payable to that buyer by the arbiter only, until the
 * appeal window ends. A merchant that goes silent after losing a dispute cannot keep the money.
 */
describe("merchant refund bond", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  async function contested(sc: Scenario) {
    const o = (await sc.kit.purchase(sc.shopUrl, [{ sku: "wine", qty: 1 }])) as { status: string; receipt: { orderId: string } };
    expect(o.status).toBe("paid");
    const rec = (await (await fetch(new URL(`/orders/${o.receipt.orderId}/clearing`, sc.shopUrl))).json()) as ClearingRecord;
    const complaint: Complaint = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, failed: ["condition:broken"], refund: "12000000", asset: "USDR", evidence: ["ab".repeat(32)], filedAt: new Date().toISOString() };
    const approval = await new AutoConsent(true, sc.world.prover(sc.ada.address)).request({ orderId: rec.orderId, orderHash: complaintHash(complaint), agent: sc.kitBadge, owner: sc.ada.address, merchantBadge: sc.shopBadge, amount: 12_000_000n, asset: "USDR", summary: "broken", reasons: [] });
    const disputed = (await (await fetch(new URL(`/orders/${rec.orderId}/complaint`, sc.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ complaint, approval }) })).json()) as ClearingRecord;
    expect(disputed.state).toBe("disputed");
    return { rec: disputed, complaint, orderId: o.receipt.orderId };
  }

  it("every paid order is bonded, and the agent checks the bond is real", async () => {
    s = await buildMockScenario({ clearing: { bond: true } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])) as { receipt: { orderId: string } };
    const d = await s.kit.settleDelivery(o.receipt.orderId);
    expect(d.status).toBe("delivered");
    expect(d.bond).toMatchObject({ ok: true, issues: [] });
    // The owner page reads it from the agent's own log.
    expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).orders[0].bond).toMatchObject({ ok: true, issues: [] });
  });

  it("the arbiter pays the buyer from the bond, even if the merchant never acts on the ruling", async () => {
    s = await buildMockScenario({ clearing: { bond: true } });
    const { rec, complaint } = await contested(s);
    const before = s.world.balance(s.kitAccount.address, "USDR");
    // The merchant goes silent. The arbiter rules for the buyer and pays from the bond itself.
    const locks = s.world.lockBook();
    const refundTx = await locks.send(rec.bond!.lockId, s.arbiter.address, s.kitAccount.address, 6_000_000n, `signet-refund:${rec.orderHash}`);
    expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before + 6_000_000n);
    // When the merchant does come back, the signed ruling (with the bond's refund tx) is recorded.
    const ruling: Resolution = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, complaintHash: complaintHash(complaint), outcome: "refunded", refund: "6000000", refundTx, by: "arbiter", reason: "half refund", decidedAt: new Date().toISOString() };
    const r = await fetch(new URL(`/orders/${rec.orderId}/ruling`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution: ruling, signature: await signAs(s.world.prover(s.arbiter.address), "signet-resolution", ruling) }) });
    expect(((await r.json()) as ClearingRecord).state).toBe("refunded");
  });

  it("a merchant with no free money cannot refund its own short delivery: the complaint stays open, and the bond covers it", async () => {
    s = await buildMockScenario({ clearing: { bond: true, shortDeliver: ["eggs"] } });
    s.world.mustAccount(s.shop.address).balances.set("USDR", 0n);
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])) as { receipt: { orderId: string } };
    const d = await s.kit.settleDelivery(o.receipt.orderId);
    expect(d.status).toBe("disputed");
    expect(d.record?.bond?.lockId).toBeTruthy();
    expect(s.merchantLedger.all.some((e) => e.data.event === "self_refund_failed")).toBe(true);
    const before = s.world.balance(s.kitAccount.address, "USDR");
    await s.world.lockBook().send(d.record!.bond!.lockId, s.arbiter.address, s.kitAccount.address, BigInt(d.refund!), `signet-refund:${d.record!.orderHash}`);
    expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before + BigInt(d.refund!));
  });

  it("the merchant cannot take the bond back early, or pay anyone but the buyer", async () => {
    s = await buildMockScenario({ clearing: { bond: true } });
    const { rec } = await contested(s);
    const locks = s.world.lockBook();
    await expect(locks.release(rec.bond!.lockId, s.shop.address, 1n)).rejects.toThrow("not_granted:release");
    await expect(locks.cancel(rec.bond!.lockId, s.shop.address)).rejects.toThrow("not_granted:cancel");
    await expect(locks.send(rec.bond!.lockId, s.shop.address, s.shop.address, 1n)).rejects.toThrow("not_granted:send");
    await expect(locks.send(rec.bond!.lockId, s.arbiter.address, s.shop.address, 1n)).rejects.toThrow("not_a_recipient");
  });
});

describe("bond rules", () => {
  const until = new Date(Date.now() + 86_400_000);
  const spec = bondSpec({ merchant: "SHOP", payer: "KIT", arbiter: "ARB", token: "USDR", amount: 100n, until, orderHash: "h" });
  const view = { id: "1,0,0", owner: "SHOP", ...spec, amount: 100n };
  const expected = { merchant: "SHOP", payer: "KIT", arbiter: "ARB", token: "USDR", amount: 100n, until, orderHash: "h" };

  it("a real bond passes; a fake one is named for what is wrong", () => {
    expect(checkBond(view, expected)).toEqual([]);
    expect(checkBond(undefined, expected)).toEqual(["bond_missing"]);
    expect(checkBond({ ...view, grants: [{ account: "SHOP", roles: ["fund", "release"] }, { account: "ARB", roles: ["send"] }] }, expected)).toContain("bond_merchant_can_withdraw");
    expect(checkBond({ ...view, recipients: ["SHOP"] }, expected)).toContain("bond_wrong_recipient");
    expect(checkBond({ ...view, amount: 50n }, expected)).toContain("bond_too_small");
    expect(checkBond({ ...view, expiry: Date.now() }, expected)).toContain("bond_expires_too_soon");
    expect(checkBond({ ...view, metadata: { signet: { order: "other" } } }, expected)).toContain("bond_other_order");
  });
});
