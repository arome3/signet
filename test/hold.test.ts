import { sign as edSign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { canonicalJson } from "../src/core/canonical.js";
import { checkHold, holdSpec } from "../src/core/hold.js";
import { checkSpendProof } from "../src/core/spendproof.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";
import { verifyReceipt } from "../src/core/receipt.js";
import { anchorPending } from "../src/core/anchor.js";
import { fetchReceiptProof } from "../src/buyer/agent.js";

/**
 * Pay on delivery on a Protocol-Level Lock: Kit pays FreshMart with a lock only FreshMart can be paid from,
 * then captures the price of what FreshMart's own signed note says was delivered. No refunds to chase.
 */
describe("pay on delivery (hold, capture, void)", () => {
  let s: Scenario;
  afterEach(() => s?.close());
  const bal = (a: string) => s.world.balance(a, "USDR");

  it("the money is held, not paid; on full delivery Kit captures it all and FreshMart is paid", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true } });
    const kit0 = bal(s.kitAccount.address), shop0 = bal(s.shop.address);
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 2 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    expect(o.receipt.hold?.lockId).toBeTruthy();
    expect(bal(s.kitAccount.address)).toBe(kit0 - BigInt(o.receipt.paid)); // locked on Kit's account
    expect(bal(s.shop.address)).toBe(shop0); // FreshMart has nothing yet
    const d = await s.kit.settleDelivery(o.receipt.orderId);
    expect(d).toMatchObject({ status: "paid_on_delivery", failed: [], capture: { captured: o.receipt.paid } });
    expect(bal(s.shop.address)).toBe(shop0 + BigInt(o.receipt.paid));
    expect(d.record?.hold?.captured).toBe(o.receipt.paid);
    // The receipt verifies against chain: the transaction funded a lock for this order, payable to FreshMart.
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);
    const proof = (await fetchReceiptProof(s.shopUrl, o.receipt.orderId))!;
    const deps = { registry: s.world.registry(), verifier: s.world.verifier(), chain: s.world.chainReader() };
    expect((await verifyReceipt(proof, deps)).checks.payment_on_chain).toMatchObject({ ok: true });
    expect((await verifyReceipt({ ...proof, receipt: { ...proof.receipt, hold: { ...proof.receipt.hold!, lockId: "9,0,0" } } }, deps)).checks.payment_on_chain).toMatchObject({ ok: false });
    // Asking again changes nothing.
    expect((await s.kit.settleDelivery(o.receipt.orderId)).capture?.captured).toBe(o.receipt.paid);
    expect(bal(s.shop.address)).toBe(shop0 + BigInt(o.receipt.paid));
  });

  it("a short delivery is paid for what arrived; the rest is back with Kit at once, no complaint, no approval", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true, shortDeliver: ["eggs"] } });
    const asked: unknown[] = [];
    const consent = (s.kit as unknown as { cfg: { consent: { request: (r: unknown) => Promise<unknown> } } }).cfg.consent;
    const inner = consent.request.bind(consent);
    consent.request = (r) => (asked.push(r), inner(r));
    const kit0 = bal(s.kitAccount.address), shop0 = bal(s.shop.address);
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])) as { status: "paid"; receipt: { orderId: string; paid: string } };
    const d = await s.kit.settleDelivery(o.receipt.orderId);
    expect(d.status).toBe("paid_on_delivery");
    expect(d.failed).toEqual(["missing:eggs:1"]);
    const half = BigInt(o.receipt.paid) / 2n;
    expect(d.capture).toMatchObject({ captured: half.toString(), released: half.toString() });
    expect(bal(s.shop.address)).toBe(shop0 + half);
    expect(bal(s.kitAccount.address)).toBe(kit0 - half);
    expect(asked).toEqual([]);
    expect(s.world.locks.get(d.capture!.lockId)!.view.amount).toBe(0n);
    // The owner sees it: held, captured for what arrived, the rest back.
    const order = ownerSnapshot(s.kitLedger.all, s.signedMandate).orders[0];
    expect(order.hold).toMatchObject({ held: o.receipt.paid, captured: half.toString(), released: half.toString(), failed: ["missing:eggs:1"] });
  });

  it("the hold counts against the budget when it is made, and the capture is not counted twice", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true }, spendProof: true });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 2 }])) as { receipt: { orderId: string; paid: string } };
    const from = s.signedMandate.mandate.spendFrom!;
    const count = async () => { const r = await checkSpendProof(await s.kit.ownSpendProof(), { account: s.kitAccount.address, from, asset: "USDR" }, s.world.spendReader()); expect(r.issues).toEqual([]); return r.spentToday; };
    expect(await count()).toBe(BigInt(o.receipt.paid));
    await s.kit.settleDelivery(o.receipt.orderId);
    expect(await count()).toBe(BigInt(o.receipt.paid));
    expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).today.spent).toBe(o.receipt.paid);
  });

  it("if Kit stalls, Kit cannot void the hold and FreshMart cannot take it; the arbiter can pay FreshMart", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 2 }])) as { receipt: { orderId: string; paid: string; hold: { lockId: string } } };
    const locks = s.world.lockBook();
    const id = o.receipt.hold.lockId;
    await expect(locks.release(id, s.kitAccount.address, 1n)).rejects.toThrow("not_granted:release");
    await expect(locks.cancel(id, s.kitAccount.address)).rejects.toThrow("not_granted:cancel");
    await expect(locks.send(id, s.shop.address, s.shop.address, 1n)).rejects.toThrow("not_granted:send");
    await expect(locks.send(id, s.kitAccount.address, s.kitAccount.address, 1n)).rejects.toThrow("not_a_recipient");
    const shop0 = bal(s.shop.address);
    await locks.send(id, s.arbiter.address, s.shop.address, BigInt(o.receipt.paid));
    expect(bal(s.shop.address)).toBe(shop0 + BigInt(o.receipt.paid));
  });

  it("complaints are for after capture; before it, the merchant says capture instead", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])) as { receipt: { orderId: string } };
    const r = await fetch(new URL(`/orders/${o.receipt.orderId}/complaint`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ complaint: { v: 1, orderId: o.receipt.orderId, orderHash: "x", failed: ["x"], refund: "1", asset: "USDR" } }) });
    expect(r.ok).toBe(false);
  });

  it("the merchant refuses a hold Kit could void, or one payable to someone else", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true } });
    const rail = s.world.rail(s.kitAccount.address);
    const req = await s.world.rail().requirements({ payTo: s.shop.address, asset: "USDR", amount: USDR(5), hold: { arbiter: s.arbiter.address, until: Date.now() + 86_400_000, orderHash: "ab".repeat(32) } });
    expect((await rail.verify(await rail.createPayment(req), req)).isValid).toBe(true);
    const tamper = async (f: (spec: Record<string, any>) => void) => {
      const p = await rail.createPayment(req);
      const tx = p.payload.signedTransaction as Record<string, any>;
      f(tx.spec);
      p.payload.signature = edSign(null, Buffer.from(canonicalJson(tx)), (s.world.mustAccount(s.kitAccount.address) as unknown as { priv: Parameters<typeof edSign>[2] }).priv).toString("hex");
      return (await rail.verify(p, req)).invalidReason;
    };
    expect(await tamper((sp) => sp.grants[0].roles.push("cancel"))).toContain("hold_payer_can_void");
    expect(await tamper((sp) => (sp.recipients = [s.kitAccount.address]))).toContain("hold_wrong_recipient");
    expect(await tamper((sp) => (sp.expiry = Date.now()))).toContain("hold_expires_too_soon");
  });
});

describe("hold rules", () => {
  const base = { payer: "KIT", merchant: "SHOP", arbiter: "ARB", token: "USDR", amount: 10n, until: 2_000_000_000_000, orderHash: "h" };
  const view = (spec = holdSpec(base)) => ({ ...spec, owner: "KIT" });
  it("a real hold passes; each wrong one is named", () => {
    expect(checkHold(view(), base)).toEqual([]);
    expect(checkHold(undefined, base)).toEqual(["hold_missing"]);
    expect(checkHold({ ...view(), owner: "EVE" }, base)).toContain("hold_not_payers");
    expect(checkHold({ ...view(), amount: 9n }, base)).toContain("hold_wrong_amount");
    expect(checkHold({ ...view(), metadata: { name: "x", signet: { order: "other", v: 1 } } }, base)).toContain("hold_other_order");
    expect(checkHold({ ...view(), grants: [...view().grants, { account: "EVE", roles: ["send"] }] }, base)).toContain("hold_unknown_grantee");
    expect(checkHold({ ...view(), grants: view().grants.map((g) => (g.account === "SHOP" ? { ...g, roles: ["send" as const] } : g)) }, base)).toContain("hold_merchant_can_take");
  });
});

describe("pay on delivery is x402 auth-capture (escrow flow) on Concordium", async () => {
  const { holdExtra, holdExtraIssues, HOLD_SCHEME } = await import("../src/core/hold.js");
  const terms = { arbiter: "arb", until: 1_800_000_000_500, orderHash: "ab".repeat(32), refundUntil: 1_800_086_400_000 };
  it("carries the scheme's own fields: escrow flow, captureDeadline = lock expiry, refundDeadline = refund window", () => {
    expect(HOLD_SCHEME).toBe("auth-capture");
    expect(holdExtra(terms)).toMatchObject({ paymentFlow: "escrow", captureDeadline: 1_800_000_000, refundDeadline: 1_800_086_400, hold: terms });
    expect(holdExtraIssues(holdExtra(terms))).toEqual([]);
  });
  it("the buyer refuses fields that disagree with the hold it is asked to fund", () => {
    expect(holdExtraIssues({ ...holdExtra(terms), captureDeadline: 1_900_000_000 })).toContain("auth_capture_deadline_mismatch");
    expect(holdExtraIssues({ ...holdExtra(terms), paymentFlow: "authorization" })).toContain("auth_capture_not_escrow");
    expect(holdExtraIssues({ ...holdExtra(terms), refundDeadline: 1 })).toContain("auth_capture_refund_deadline");
    expect(holdExtraIssues({})).toEqual(["hold_terms_missing"]);
  });
});
