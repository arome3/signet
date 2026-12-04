import { afterEach, describe, expect, it } from "vitest";
import { adaMandate, buildMockScenario, type Scenario } from "../demo/scenario.js";
import { evaluateMandate, parseMandate, type PaymentIntent } from "../src/core/mandate.js";

const intent: PaymentIntent = { merchant: { badge: "SHOP", verified: true, business: true }, asset: "USDR", amount: 1_000_000n, categories: ["groceries"], description: "bread" };
const m = parseMandate({ ...adaMandate("AGENT", "OWNER"), maxPaymentsPerHour: 3 });

describe("velocity limit (payments per hour)", () => {
  it("the payment that would exceed the hourly count needs the owner", () => {
    expect(evaluateMandate(m, intent, 0n, new Date(), { paymentsLastHour: 2 }).decision).toBe("allow");
    const over = evaluateMandate(m, intent, 0n, new Date(), { paymentsLastHour: 3 });
    expect(over.decision).toBe("consent");
    expect(over.reasons).toContain("velocity_limit_exceeded");
  });

  it("fails closed: a limit nobody can count asks the owner", () => {
    const r = evaluateMandate(m, intent, 0n);
    expect(r.decision).toBe("consent");
    expect(r.reasons).toEqual(["velocity_unverifiable"]);
  });

  it("mandates without a velocity limit are unchanged (same hash, same decisions)", () => {
    const plain = adaMandate("AGENT", "OWNER");
    expect("maxPaymentsPerHour" in parseMandate(plain)).toBe(false);
    expect(evaluateMandate(parseMandate(plain), intent, 0n).decision).toBe("allow");
  });

  it("rejects nonsense limits", () => {
    expect(() => parseMandate({ ...adaMandate("A", "O"), maxPaymentsPerHour: 0 })).toThrow();
    expect(() => parseMandate({ ...adaMandate("A", "O"), maxPaymentsPerHour: 1.5 })).toThrow();
  });
});

describe("velocity limit, end to end", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("a runaway loop meets the owner at the third payment in an hour; the merchant counts from chain", async () => {
    let asked = 0;
    s = await buildMockScenario({ spendProof: true, mandate: { maxPaymentsPerHour: 2 }, approve: () => (asked++, false) });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }])).status).toBe("paid");
    expect(asked).toBe(0);
    const third = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(asked).toBe(1);
    expect(third.status).toBe("denied");
    expect((third as { reasons: string[] }).reasons).toContain("velocity_limit_exceeded");
  });

  it("with the owner's approval the third payment goes through, and the merchant accepts it", async () => {
    s = await buildMockScenario({ spendProof: true, mandate: { maxPaymentsPerHour: 2 }, approve: true });
    for (const sku of ["bread", "milk"]) expect((await s.kit.purchase(s.shopUrl, [{ sku, qty: 1 }])).status).toBe("paid");
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 1 }])).status).toBe("paid");
    // FreshMart counted the agent's payments from chain itself and saw the third one needed the owner.
    const reasons = s.merchantLedger.all.map((e) => e.data.mandateReasons).filter(Array.isArray).flat();
    expect(reasons).toContain("velocity_limit_exceeded");
  });
});
