import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, METERED_DATA_AGENT, USDR, type Scenario } from "../demo/scenario.js";
import { H } from "../src/core/protocol.js";

/**
 * Metered payments (x402 `upto`, on a Protocol-Level Lock): Kit holds the cap for 5 price comparisons,
 * uses some in a session, each answer signed by PriceCheck for that call, and pays only for what it used.
 */
describe("metered session (upto on a lock)", () => {
  let s: Scenario;
  afterEach(() => s?.close());
  const bal = (a: string) => s.world.balance(a, "USDR");
  const open = async (cap: number) => {
    s = await buildMockScenario({ extraShops: [METERED_DATA_AGENT] });
    const o = await s.kit.purchase(s.extra.pricecheck.url, [{ sku: "compare", qty: cap }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    return o.receipt;
  };

  it("holds the cap, serves signed calls, and captures only the calls used; the rest comes back", async () => {
    const r = await open(5);
    const pc = s.extra.pricecheck.account;
    const kit0 = bal(s.kitAccount.address) + BigInt(r.paid); // before the hold
    expect(r.hold?.lockId).toBeTruthy();
    expect(bal(pc)).toBe(0n);
    const a = await s.kit.use(r.orderId);
    const b = await s.kit.use(r.orderId);
    expect(a).toMatchObject({ ok: true, n: 1, content: { call: 1 } });
    expect(b).toMatchObject({ ok: true, n: 2, content: { call: 2 } });
    const d = await s.kit.closeSession(r.orderId);
    expect(d).toMatchObject({ status: "paid_on_delivery", capture: { captured: USDR(0.1).toString(), released: USDR(0.15).toString() } });
    expect(bal(pc)).toBe(USDR(0.1));
    expect(bal(s.kitAccount.address)).toBe(kit0 - USDR(0.1));
    expect(await s.kit.use(r.orderId)).toEqual({ ok: false, reasons: ["session_closed"] });
  });

  it("the cap is the cap: no call past it", async () => {
    const r = await open(1);
    expect((await s.kit.use(r.orderId)).ok).toBe(true);
    expect(await s.kit.use(r.orderId)).toEqual({ ok: false, reasons: ["session_cap_reached:1"] });
    expect((await s.kit.closeSession(r.orderId)).capture?.captured).toBe(USDR(0.05).toString());
  });

  it("only the paying agent can use or close the session (the secret never appears in the receipt)", async () => {
    const r = await open(3);
    expect(JSON.stringify(r)).not.toContain("session");
    for (const path of ["use", "close"]) {
      const res = await fetch(new URL(`/orders/${r.orderId}/${path}`, s.extra.pricecheck.url), { method: "POST", headers: { [H.session]: "ab".repeat(32) } });
      expect(res.status).toBe(403);
    }
  });

  it("a restarted agent can still use and close its session (secret kept privately in its ledger)", async () => {
    const r = await open(2);
    const k = s.kit as unknown as { sessions: Map<string, string>; paidOrders: Map<string, unknown> };
    k.sessions.clear();
    k.paidOrders.clear();
    expect((await s.kit.use(r.orderId)).ok).toBe(true);
    expect((await s.kit.closeSession(r.orderId)).capture?.captured).toBe(USDR(0.05).toString());
  });
});
