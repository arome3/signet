import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, SHORT_DELIVERY_STEP, type Scenario } from "../demo/scenario.js";
import { markdownToHtml, OwnerConsole } from "../src/owner/console.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";

describe("owner page", () => {
  let s: Scenario;
  let c: OwnerConsole | undefined;
  afterEach(() => {
    c?.close();
    s?.close();
  });

  const consoleFor = (sc: Scenario) => {
    const ref = sc.signedMandate.mandate.credential!;
    const reader = sc.world.credentialReader();
    return new OwnerConsole({
      agentName: "Kit",
      network: "test",
      decimals: 6,
      mandate: sc.signedMandate,
      ledger: () => sc.kitLedger,
      credentialStatus: async () => (await reader.status(ref.registry, ref.holderKey)) ?? "unverifiable",
      stop: async () => (sc.stopKit(), undefined),
      resume: async () => (sc.restoreKit(), undefined),
    });
  };

  it("summarises the day from the agent's ledger: paid, blocked, refunded", async () => {
    s = await buildMockScenario({ credential: true, clearing: { shortDeliver: ["eggs"] } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "cigarettes", qty: 1 }])).status).toBe("denied");
    expect((await SHORT_DELIVERY_STEP.run(s)).status).toBe("refunded");
    const snap = ownerSnapshot(s.kitLedger.all, s.signedMandate);
    const statuses = snap.orders.map((o) => o.status).sort();
    expect(statuses).toEqual(["paid", "refunded", "refused"]);
    expect(snap.orders.find((o) => o.status === "refused")!.reasons).toContain("category_blocked:tobacco");
    const refunded = snap.orders.find((o) => o.status === "refunded")!;
    expect(refunded.refund?.tx).toBeTruthy();
    expect(refunded.merchant.verified).toBe(true);
    expect(BigInt(snap.today.spent)).toBe(2_500_000n + 6_400_000n);
    expect(BigInt(snap.today.refunded)).toBe(3_200_000n);
    expect(BigInt(snap.today.remaining)).toBe(50_000_000n - (8_900_000n - 3_200_000n));
  });

  it("Stop needs the page's token, then every merchant refuses the agent until Resume", async () => {
    s = await buildMockScenario({ credential: true });
    c = consoleFor(s);
    const url = await c.start(0);
    // A cross-site request cannot carry the token: refused, nothing revoked.
    expect((await fetch(`${url}/api/stop`, { method: "POST" })).status).toBe(403);
    expect((await (await fetch(`${url}/api/state`)).json()).credentialState).toBe("active");
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
    const post = (p: string) => fetch(`${url}${p}`, { method: "POST", headers: { "x-signet-owner": token } });
    expect((await post("/api/stop")).status).toBe(200);
    expect((await (await fetch(`${url}/api/state`)).json()).credentialState).toBe("revoked");
    const refused = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(refused.status).toBe("denied");
    expect((refused as { reasons: string[] }).reasons).toContain("credential_revoked");
    const state = await (await fetch(`${url}/api/state`)).json();
    expect(state.standalone[0].reasons).toContain("credential_revoked");
    expect((await post("/api/resume")).status).toBe(200);
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
  });

  it("serves an evidence pack per order, and 404 for unknown orders", async () => {
    s = await buildMockScenario({ credential: true });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    c = consoleFor(s);
    const url = await c.start(0);
    const id = o.status === "paid" ? o.receipt.orderId : "";
    const page = await (await fetch(`${url}/evidence/${id}`)).text();
    expect(page).toContain("<h2>Who authorised it</h2>");
    expect(page).toContain("<table>");
    expect((await fetch(`${url}/evidence/ord_nope`)).status).toBe(404);
  });

  it("escapes everything in rendered evidence", () => {
    const html = markdownToHtml('# A <script>alert(1)</script>\n- **b** `c<d>`\n| x | y |\n|---|---|\n| <i> | 2 |');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<i>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>b</strong>");
  });
});
