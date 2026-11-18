import { afterEach, describe, expect, it } from "vitest";
import { ownerSnapshot } from "../src/owner/snapshot.js";
import { adaMandate, buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { AutoConsent } from "../src/core/consent.js";
import { evaluateMandate, parseMandate, requiredApprovals } from "../src/core/mandate.js";

/**
 * Company mode: an approval matrix (over 20: one director; over 40: two of three) and split-purchase
 * detection counted from chain. The company's account owns the mandate; directors approve from their own.
 */
const tiers = [
  { above: USDR(20), required: 1 },
  { above: USDR(40), required: 2 },
];
const reasons = (o: unknown) => (o as { reasons?: string[] }).reasons ?? [];

describe("company mode, end to end", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("a 45 USDR purchase needs two directors: with two it is paid; the merchant checked both", async () => {
    s = await buildMockScenario({ company: { directors: 3, tiers } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }])).status).toBe("paid");
    expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).orders[0].approval).toMatchObject({ approved: true, approvers: 2 });
  });

  it("with only one director willing, the quorum is not met and nothing is paid", async () => {
    s = await buildMockScenario({ company: { directors: 3, tiers, approve: (i) => i === 0 } });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }]);
    expect(o.status).toBe("denied");
  });

  it("an agent that sends one director's approval where two are needed is refused by the merchant", async () => {
    let director = "";
    s = await buildMockScenario({
      company: { directors: 3, tiers },
      // A compromised agent runtime: asks one director only and passes that off as enough.
      consent: { request: async (r) => ({ ...(await new AutoConsent(true, s.world.prover(director)).request({ ...r, owner: director })), approver: director }) },
    });
    director = s.directors[0].address;
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }]);
    expect(o.status).toBe("denied");
    expect(reasons(o)).toContain("approval_quorum_not_met:1/2");
  });

  it("a 22.40 USDR purchase needs one director", async () => {
    s = await buildMockScenario({ company: { directors: 3, tiers, approve: (i) => i === 2 } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 7 }])).status).toBe("paid");
  });

  it("splitting a purchase to stay under the limit is caught: the second part needs a director", async () => {
    s = await buildMockScenario({ spendProof: true, company: { directors: 3, tiers, approve: () => false, splitWindowMinutes: 60 } });
    // 19.20 is under the 20 per-payment limit: no approval needed.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 6 }])).status).toBe("paid");
    // 3.20 more within the hour makes 22.40: a split purchase. No director approves: refused.
    const second = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 1 }]);
    expect(second.status).toBe("denied");
    expect(reasons(second)).toContain("split_purchase_suspected");
  });
});

describe("approval matrix and split rules", () => {
  const m = parseMandate({ ...adaMandate("AGENT-BADGE", "COMPANY-ACCOUNT"), approvals: { approvers: ["DIRECTOR-1", "DIRECTOR-2", "DIRECTOR-3"], tiers: tiers.map((t) => ({ above: t.above.toString(), required: t.required })) }, splitWindowMinutes: 60 });

  it("the highest tier the amount exceeds sets the quorum", () => {
    expect(requiredApprovals(m, USDR(10))).toBe(1);
    expect(requiredApprovals(m, USDR(25))).toBe(1);
    expect(requiredApprovals(m, USDR(45))).toBe(2);
  });

  it("a matrix needing more directors than listed is invalid", () => {
    expect(() => parseMandate({ ...adaMandate("AGENT-BADGE", "COMPANY-ACCOUNT"), approvals: { approvers: ["DIRECTOR-1"], tiers: [{ above: "0", required: 2 }] } })).toThrow();
  });

  it("split detection: under the limit alone, over it with what came before in the window; unverifiable asks", () => {
    const intent = { merchant: { badge: "SHOP-BADGE", verified: true, business: true }, asset: "USDR", amount: USDR(5), categories: ["groceries"], description: "x" };
    const now = new Date();
    expect(evaluateMandate(m, intent, 0n, now, { recent: [] }).decision).toBe("allow");
    expect(evaluateMandate(m, intent, 0n, now, { recent: [{ amount: USDR(16), time: now.getTime() - 5 * 60_000 }] }).reasons).toContain("split_purchase_suspected");
    expect(evaluateMandate(m, intent, 0n, now, { recent: [{ amount: USDR(16), time: now.getTime() - 61 * 60_000 }] }).decision).toBe("allow");
    expect(evaluateMandate(m, intent, 0n, now).reasons).toContain("split_unverifiable");
  });
});
