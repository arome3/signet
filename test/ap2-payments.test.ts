import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { H } from "../src/core/protocol.js";

/**
 * AP2 on every payment within the limits: Kit closes today's open payment mandate (issued by Ada's CIS-4
 * registry key) for this payee, amount and order; FreshMart checks it by AP2's rules against the issuer
 * key it reads from chain, with the budget from Signet's spend count.
 */
describe("AP2 closed payment mandates on payments", () => {
  let s: Scenario;
  afterEach(() => s?.close());
  const opts = { ap2: true, credential: true, spendProof: true } as const;
  const verified = (sc: Scenario) => sc.merchantLedger.all.filter((e) => e.type === "payment_verified").map((e) => e.data.ap2);
  const reasons = (o: unknown) => (o as { reasons?: string[] }).reasons ?? [];

  it("a payment within the limits carries an AP2 mandate the merchant verifies", async () => {
    s = await buildMockScenario(opts);
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect(verified(s)[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("an over-limit payment carries the owner's approval instead (AP2's human-present case)", async () => {
    s = await buildMockScenario(opts);
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }])).status).toBe("paid");
    expect(verified(s)[0]).toBeUndefined();
  });

  it("refused: an altered AP2 mandate, and a missing one", async () => {
    const mangle = (how: "strip" | "flip"): typeof fetch => async (input, init) => {
      const h = new Headers(init?.headers);
      const a = h.get(H.ap2);
      if (a) how === "strip" ? h.delete(H.ap2) : h.set(H.ap2, a.replace(/~([^~]+)~([^~]+)~$/, (_m, kb, d) => `~${kb}~${d.slice(0, -2)}AA~`));
      return fetch(input, { ...init, headers: h });
    };
    s = await buildMockScenario({ ...opts, kitFetch: mangle("strip") });
    expect(reasons(await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("ap2_mandate_missing");
    s.close();
    s = await buildMockScenario({ ...opts, kitFetch: mangle("flip") });
    const r = reasons(await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]));
    expect(r.some((x) => x.startsWith("ap2:"))).toBe(true);
  });
});
