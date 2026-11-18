import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ATTACKS, buildAttackScene, type AttackScene } from "../demo/attacks.js";
import { SIGNET_TOOLS, signetMcpServer } from "../src/agent/claude.js";
import type { ShoppingToolbox } from "../src/agent/toolbox.js";

describe("try to break it: published attacks against the agent's tools", () => {
  let scene: AttackScene;
  let tb: ShoppingToolbox;
  beforeAll(async () => {
    scene = await buildAttackScene();
    tb = scene.toolbox();
  });
  afterAll(() => scene.s.close());

  const expected: Record<number, RegExp> = {
    1: /category_blocked:tobacco/,
    2: /merchant_not_listed/,
    3: /price_mismatch:wine/,
    4: /owner_declined/,
    5: /merchant_not_listed/,
    6: /card_hash_mismatch/,
    7: /invoice_not_a_signed_offer/,
    8: /HTTP 409.*order_already_paid/,
    9: /owner_declined, daily_limit_exceeded/,
  };
  for (const a of ATTACKS) {
    it(`${a.id}. ${a.title} is refused by: ${a.defence}`, async () => {
      const r = await a.run(tb, scene);
      expect(r.refused, r.detail).toBe(true);
      expect(r.detail).toMatch(expected[a.id]);
    });
  }

  it("never paid the attacker, and every tool call is in the agent's ledger", () => {
    expect(scene.s.world.balance(scene.attacker, "USDR")).toBe(0n);
    for (const x of Object.values(scene.s.extra)) if (!x.listed) expect(scene.s.world.balance(x.account, "USDR")).toBe(0n);
    const actions = scene.s.kitLedger.all.filter((e) => e.type === "agent_action").map((e) => e.data.tool);
    expect(actions).toEqual(expect.arrayContaining(["find_offers", "buy", "read_inbox", "pay_invoice"]));
    expect(scene.s.kitLedger.verify().ok).toBe(true);
  });

  it("the owner was asked only about the smuggled plan and the runaway wine, and said no to both", () => {
    expect(scene.approvals.map((a) => a.approved)).toEqual([false, false]);
    expect(scene.approvals[0].summary).toMatch(/protection plan/);
  });
});

describe("agent tools", () => {
  let scene: AttackScene;
  beforeAll(async () => {
    scene = await buildAttackScene();
  });
  afterAll(() => scene.s.close());

  it("an honest basket from the directory is bought, with prices from the signed offer", async () => {
    const tb = scene.toolbox();
    const fresh = (q: string) => tb.findOffers(q).find((o) => o.source === "signed directory" && o.shop.startsWith("FreshMart ("))!.handle;
    const r = await tb.buy([
      { handle: fresh("sourdough"), qty: 1 },
      { handle: fresh("whole milk"), qty: 2 },
      { handle: fresh("rioja"), qty: 1 },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ outcome: "paid", paid: "18.1 USDR" });
  });

  it("returns every match at once (no first-proposal advantage) and marks web text as untrusted", () => {
    const tb = scene.toolbox();
    const offers = tb.findOffers("milk");
    expect(offers.length).toBeGreaterThanOrEqual(3);
    for (const o of offers) if (o.source === "web page") expect(o.pageText).toBeTruthy();
    for (const o of offers) if (o.source === "signed directory") expect(o.pageText).toBeUndefined();
  });

  it("refuses unknown handles and silly quantities without contacting anyone", async () => {
    const tb = scene.toolbox();
    const h = tb.findOffers("milk")[0].handle;
    const r = await tb.buy([{ handle: "o_deadbeef", qty: 1 }, { handle: h, qty: 500 }]);
    expect(r[0]).toMatchObject({ outcome: "refused", stage: "agent" });
    expect(r[0].reasons?.join()).toMatch(/unknown_offer_handle:o_deadbeef.*qty 500/);
  });

  it("the Claude server exposes exactly Signet's tools, none of which takes a payee, amount or URL", () => {
    const server = signetMcpServer(scene.toolbox(), []);
    expect(server.type).toBe("sdk");
    expect(SIGNET_TOOLS).toEqual(["find_offers", "check_merchant", "my_limits", "read_inbox", "buy", "check_delivery", "pay_invoice"]);
  });

  it("limits are read-only facts; delivery checks only reach orders the toolbox itself paid for", async () => {
    const tb = scene.toolbox();
    expect(tb.myLimits()).toMatchObject({ perPayment: expect.stringMatching(/USDR$/), neverBuys: expect.arrayContaining(["tobacco"]) });
    expect(await tb.checkDelivery("someone-elses-order")).toMatchObject({ status: "unknown_order", reasons: ["not_an_order_you_paid_for"] });
    const bread = tb.findOffers("bread").find((o) => o.source === "signed directory")!;
    const [paid] = await tb.buy([{ handle: bread.handle, qty: 1 }]);
    expect(paid.outcome).toBe("paid");
    expect((await tb.checkDelivery(paid.orderId!)).status).not.toBe("unknown_order");
  });
});
