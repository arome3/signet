import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, CATALOG, type Scenario } from "../demo/scenario.js";
import { previewTask } from "../src/app/tasks.js";

describe("What would Moss do? (dry run)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("checks a task against the rules and writes, reserves and pays nothing", async () => {
    s = await buildMockScenario();
    const shop = { badge: s.shopBadge, name: "FreshMart" };
    const before = s.kitLedger.all.length;
    expect(previewTask(s.kit, "groceries", CATALOG, shop)).toMatchObject({ supported: true, amount: "4300000", decision: "allow", todayAfter: "4300000" });
    expect(previewTask(s.kit, "eggs7", CATALOG, shop)).toMatchObject({ amount: "22400000", decision: "consent", reasons: ["per_payment_limit_exceeded"] });
    expect(previewTask(s.kit, "cigarettes", CATALOG, shop)).toMatchObject({ decision: "deny" });
    expect(previewTask(s.kit, "cigarettes", CATALOG, shop).reasons).toContain("category_blocked:tobacco");
    expect(previewTask(s.kit, "wine", CATALOG, shop)).toMatchObject({ ageCheck: 18 });
    expect(previewTask(s.kit, "hire", CATALOG, shop)).toEqual({ supported: false });
    expect(s.kitLedger.all.length).toBe(before);
    // And it tracks real spending: after a paid purchase, the same eggs land further into the day.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }])).status).toBe("paid");
    expect(previewTask(s.kit, "eggs7", CATALOG, shop).todayAfter).toBe("26700000");
  });
});
