import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { evaluateMandate, parseMandate } from "../src/core/mandate.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";

/** The total limit is a running total since the mandate started, enforced by the agent and by the merchant. */
describe("total limit", () => {
  let s: Scenario | undefined;
  afterEach(() => s?.close());

  const m = parseMandate({
    version: 1, agent: "AGENT-BADGE", owner: "OWNER-ACCOUNT", asset: "USDR", perPaymentLimit: "20", dailyLimit: "50", hardLimit: "200",
    allowedCategories: [], blockedCategories: [], consentCategories: [], merchantPolicy: { requireVerifiedBadge: false, requireBusinessOwner: false, allowlist: [] }, validUntil: "2099-01-01T00:00:00Z",
  });
  const intent = (amount: bigint) => ({ merchant: { badge: "M", verified: true, business: true }, asset: "USDR", amount, categories: ["groceries"], description: "x" });

  it("refuses a payment that would take the total past the limit; no approval lifts it", () => {
    expect(evaluateMandate(m, intent(10n), 0n, new Date(), { spentTotal: 190n }).decision).not.toBe("deny");
    expect(evaluateMandate(m, intent(11n), 0n, new Date(), { spentTotal: 190n })).toMatchObject({ decision: "deny", reasons: expect.arrayContaining(["hard_limit_exceeded"]) });
    // Not counted (no history): only a single payment over the limit is refused, as before.
    expect(evaluateMandate(m, intent(11n), 0n, new Date()).decision).not.toBe("deny");
    expect(evaluateMandate(m, intent(201n), 0n, new Date()).reasons).toContain("hard_limit_exceeded");
  });

  it("the agent stops itself at the total", async () => {
    s = await buildMockScenario({ spendProof: true, mandate: { hardLimit: USDR(10).toString() } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }])).status).toBe("paid"); // 4.30
    expect(s.kit.spentTotal()).toBe(USDR(4.3));
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]); // +6.40 = 10.70 > 10
    expect(o).toMatchObject({ status: "denied", reasons: ["hard_limit_exceeded"] });
    // The owner page counts the same figure.
    expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).lifetime.spent).toBe(USDR(4.3).toString());
  });

  it("an agent that hides its spending is stopped by the merchant, counting from chain", async () => {
    s = await buildMockScenario({ spendProof: true, mandate: { hardLimit: USDR(10).toString() } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])).status).toBe("paid"); // 6.40
    (s.kit as unknown as { spentTotal: () => bigint }).spentTotal = () => 0n;
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]); // 12.80 > 10 on chain
    expect(o.status).not.toBe("paid");
    const why = s.merchantLedger.all.map((e) => e.data.reasons).filter(Array.isArray).flat();
    expect(why).toContain("mandate:hard_limit_exceeded");
  });
});
