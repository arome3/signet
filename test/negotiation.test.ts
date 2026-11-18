import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { agentCounter, merchantAnswer, signCounter } from "../src/core/negotiation.js";
import { H } from "../src/core/protocol.js";
import { quote } from "./helpers.js";

/**
 * Negotiation: at most three signed rounds, in code. FreshMart's floor is 90% of list; Kit opens at 85% and
 * concedes halfway each round. The agreed price is a discount on a new signed offer that passes every check.
 */
describe("negotiation rules (core/negotiation.ts)", () => {
  it("three rounds from a 10.00 list, floor 9.00, opening 8.50: settles at 9.03, never below the floor", () => {
    const list = 1000n;
    const r1 = agentCounter({ offer: list, openingBps: 8500n, round: 1 });
    expect(r1).toBe(850n);
    const a1 = merchantAnswer({ list, floorBps: 9000n, ask: list, counter: r1, round: 1 });
    expect(a1).toEqual({ kind: "ask", ask: 925n });
    const r2 = agentCounter({ offer: list, openingBps: 8500n, round: 2, lastCounter: r1, ask: 925n });
    expect(r2).toBe(888n);
    const a2 = merchantAnswer({ list, floorBps: 9000n, ask: 925n, counter: r2, round: 2 });
    expect(a2).toEqual({ kind: "ask", ask: 907n });
    const r3 = agentCounter({ offer: list, openingBps: 8500n, round: 3, lastCounter: r2, ask: 907n });
    expect(merchantAnswer({ list, floorBps: 9000n, ask: 907n, counter: r3, round: 3 })).toEqual({ kind: "final", price: 903n });
    // At or above the floor is accepted at once; an ask is never below the floor.
    expect(merchantAnswer({ list, floorBps: 9000n, ask: list, counter: 950n, round: 1 })).toEqual({ kind: "accept", price: 950n });
    expect(merchantAnswer({ list, floorBps: 9000n, ask: 901n, counter: 100n, round: 1 })).toEqual({ kind: "ask", ask: 900n });
  });
});

describe("negotiation, end to end", () => {
  let s: Scenario;
  afterEach(() => s?.close());
  const negotiating = () => buildMockScenario({ negotiation: { floorBps: 9000, openingBps: 8500 } });

  it("Kit gets FreshMart's 16.00 basket for less, the discount signed in the order, paid and receipted", async () => {
    s = await negotiating();
    const shop0 = s.world.balance(s.shop.address, "USDR");
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 5 }]);
    if (o.status !== "paid") throw new Error(o.reasons.join());
    const paid = BigInt(o.receipt.paid);
    expect(paid < USDR(16)).toBe(true);
    expect(paid >= USDR(14.4)).toBe(true); // never below FreshMart's 90% floor
    expect(s.world.balance(s.shop.address, "USDR")).toBe(shop0 + paid);
    const rounds = s.kitLedger.all.filter((e) => e.type === "negotiation");
    expect(rounds.length).toBeGreaterThanOrEqual(1);
    expect(rounds.at(-1)!.data.agreed).toBe(o.receipt.paid);
  });

  it("without negotiation configured, nothing changes: the listed price is paid", async () => {
    s = await buildMockScenario();
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 5 }]);
    expect(o.status === "paid" && o.receipt.paid).toBe(USDR(16).toString());
  });

  it("a short delivery on a discounted order refunds the paid share, not the list price", async () => {
    s = await buildMockScenario({ negotiation: { floorBps: 9000, openingBps: 8500 }, clearing: { shortDeliver: ["eggs"] } });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    if (o.status !== "paid") throw new Error(o.reasons.join());
    const d = await s.kit.settleDelivery(o.receipt.orderId);
    expect(d.status).toBe("refunded");
    expect(BigInt(d.refund!)).toBe(BigInt(o.receipt.paid) / 2n);
  });

  it("refused: a counter not signed by the buyer, a replayed round, a counter above the ask; the replaced quote is dead", async () => {
    s = await negotiating();
    const q = await quote(s, [{ sku: "eggs", qty: 5 }]);
    const post = (body: unknown) => fetch(new URL(`/orders/${q.offer.order.id}/counter`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const c = { v: 1 as const, orderId: q.offer.order.id, orderHash: q.offer.orderHash, session: q.offer.session, total: USDR(13).toString(), round: 1 };
    // Signed by an account that is neither Kit's nor its owner's (the owner may bargain for her own agent).
    const forged = await signCounter(c, s.world.prover(s.fake.address), "nonce-forged-1");
    expect(((await (await post(forged)).json()) as { reasons: string[] }).reasons).toEqual(["counter_bad_signature"]);
    expect(((await (await post(await signCounter({ ...c, total: USDR(17).toString() }, s.world.prover(s.kitAccount.address), "nonce-1234"))).json()) as { reasons: string[] }).reasons).toEqual(["counter_not_below_ask"]);
    const ok = await post(await signCounter(c, s.world.prover(s.kitAccount.address), "nonce-1234"));
    expect(ok.status).toBe(409); // 13.00 < 14.40 floor: an ask comes back
    expect(((await (await post(await signCounter(c, s.world.prover(s.kitAccount.address), "nonce-1234"))).json()) as { reasons: string[] }).reasons).toEqual(["counter_malformed"]); // round 1 again
    // Round 2: Kit takes FreshMart's ask (14.50 = halfway between 13.00 and 16.00, above the 14.40 floor).
    const agree = await post(await signCounter({ ...c, total: USDR(14.5).toString(), round: 2 }, s.world.prover(s.kitAccount.address), "nonce-5678"));
    expect(agree.status).toBe(402);
    expect(agree.headers.get(H.paymentRequired)).toBeTruthy();
    const replaced = await fetch(new URL(`/orders/${q.offer.order.id}/pay`, s.shopUrl), { method: "POST" });
    expect(((await replaced.json()) as { reasons: string[] }).reasons).toEqual(["order_already_used"]);
  });
});

describe("negotiation on the owner page", () => {
  it("one order, saying what was asked and what was agreed; replaced quotes do not show", async () => {
    const { ownerSnapshot } = await import("../src/owner/snapshot.js");
    const s = await buildMockScenario({ negotiation: { floorBps: 9000, openingBps: 8500 } });
    try {
      const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 5 }]);
      if (o.status !== "paid") throw new Error(o.reasons.join());
      const snap = ownerSnapshot(s.kitLedger.all, s.signedMandate);
      expect(snap.orders).toHaveLength(1);
      expect(snap.orders[0]).toMatchObject({ status: "paid", negotiatedFrom: USDR(16).toString(), total: o.receipt.paid });
    } finally {
      s.close();
    }
  });
});
