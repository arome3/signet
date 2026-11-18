import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, SHORT_DELIVERY_STEP, USDR, type Scenario } from "../demo/scenario.js";
import { mockApp, type SignetApp } from "../src/app/app.js";
import { complaintHash, type ClearingRecord, type Complaint, type Resolution } from "../src/core/clearing.js";
import { AutoConsent } from "../src/core/consent.js";
import { AuditLedger } from "../src/core/ledger.js";
import { signAs } from "../src/core/signing.js";
import { MerchantConsole } from "../src/seller/console.js";
import { merchantSnapshot, QUOTE_ABANDONED_AFTER_MS } from "../src/seller/snapshot.js";

const snap = (s: Scenario, now?: Date) =>
  merchantSnapshot({ entries: s.merchantLedger.all, privateRecord: (seq) => s.merchantLedger.privateRecord(seq), clearing: s.shopView().clearing(), log: s.shopView().log(), asset: "USDR" }, now);

/** Ada complains that a fully delivered order arrived broken; FreshMart's own note does not support it. */
async function contest(s: Scenario, orderId: string, refund: string) {
  const rec = (await (await fetch(new URL(`/orders/${orderId}/clearing`, s.shopUrl))).json()) as ClearingRecord;
  const complaint: Complaint = { v: 1, orderId, orderHash: rec.orderHash, failed: ["condition:broken"], refund, asset: "USDR", evidence: [], filedAt: new Date().toISOString() };
  const approval = await new AutoConsent(true, s.world.prover(s.ada.address)).request({ orderId, orderHash: complaintHash(complaint), agent: s.kitBadge, owner: s.ada.address, merchantBadge: s.shopBadge, amount: BigInt(refund), asset: "USDR", summary: "broken", reasons: [] });
  const r = await fetch(new URL(`/orders/${orderId}/complaint`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ complaint, approval }) });
  expect(((await r.json()) as ClearingRecord).state).toBe("disputed");
  return { rec, complaint };
}

async function rule(s: Scenario, rec: ClearingRecord, complaint: Complaint, outcome: "refunded" | "rejected", refund: string) {
  const resolution: Resolution = { v: 1, orderId: rec.orderId, orderHash: rec.orderHash, complaintHash: complaintHash(complaint), outcome, refund, by: "arbiter", reason: outcome === "rejected" ? "no evidence of breakage" : "half refund", decidedAt: new Date().toISOString() };
  const r = await fetch(new URL(`/orders/${rec.orderId}/ruling`, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resolution, signature: await signAs(s.world.prover(s.arbiter.address), "signet-resolution", resolution) }) });
  expect(r.status).toBe(200);
}

describe("merchant snapshot", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("counts today's sales and refunds and shows each order's status, items and clearing", async () => {
    s = await buildMockScenario({ clearing: { shortDeliver: ["eggs"] } });
    const bread = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(bread.status).toBe("paid");
    expect((await SHORT_DELIVERY_STEP.run(s)).status).toBe("refunded");
    const wine = (await s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }])) as { status: string; receipt: { orderId: string } };
    expect(wine.status).toBe("paid");
    const { rec, complaint } = await contest(s, wine.receipt.orderId, "12000000");

    const m = snap(s);
    expect(m.orders.map((o) => o.status)).toEqual(["disputed", "refunded", "paid"]);
    expect(BigInt(m.today.sales)).toBe(2_500_000n + 6_400_000n + 12_000_000n);
    expect(m.today.refunds).toBe("3200000");
    expect(BigInt(m.today.net)).toBe(20_900_000n - 3_200_000n);
    expect(m.today.paid).toBe(3);
    expect(m.openComplaints).toBe(1);

    const paid = m.orders[2];
    expect(paid).toMatchObject({ buyer: s.kitBadge, payer: s.kitAccount.address, total: "2500000", items: [{ sku: "bread", name: "Sourdough loaf", qty: 1 }] });
    expect(paid.paymentTx).toBeTruthy();
    expect(paid.receiptHash).toBeTruthy();
    expect(paid.delivery?.shortfall).toEqual([]);

    const refunded = m.orders[1];
    expect(refunded.delivery).toMatchObject({ lines: [{ sku: "eggs", qty: 1 }], shortfall: ["missing:eggs:1"] });
    expect(refunded.complaint).toMatchObject({ failed: ["missing:eggs:1"], refund: "3200000", noteConfirms: true });
    expect(refunded.refund).toMatchObject({ amount: "3200000", by: "merchant" });
    expect(refunded.refund?.tx).toBeTruthy();

    // The contested complaint: the buyer's claim beside what the merchant's own signed note says.
    const open = m.orders[0];
    expect(open.complaint).toMatchObject({ hash: complaintHash(complaint), failed: ["condition:broken"], refund: "12000000", noteConfirms: false });
    expect(open.delivery?.shortfall).toEqual([]);
    expect(open.ageOver).toBe(18);

    await rule(s, rec, complaint, "rejected", "0");
    const after = snap(s);
    expect(after.orders[0]).toMatchObject({ status: "ruled", ruling: { outcome: "rejected", reason: "no evidence of breakage" }, finality: "provisional" });
    expect(after.openComplaints).toBe(0);
  });

  it("an arbiter's refund counts as a refund today, with the ruling", async () => {
    s = await buildMockScenario({ clearing: { appealSeconds: 0 } });
    const wine = (await s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }])) as { receipt: { orderId: string } };
    const { rec, complaint } = await contest(s, wine.receipt.orderId, "12000000");
    await rule(s, rec, complaint, "refunded", "6000000");
    const m = snap(s);
    expect(m.orders[0]).toMatchObject({ status: "refunded", refund: { amount: "6000000", by: "arbiter" }, ruling: { outcome: "refunded", refund: "6000000" }, finality: "final" });
    expect(m.today.refunds).toBe("6000000");
  });

  it("lists agents turned away at the door, and refused payments with their reasons", async () => {
    s = await buildMockScenario();
    const r = await fetch(new URL("/orders", s.shopUrl), { method: "POST", headers: { "content-type": "application/json", "X-SIGNET-AGENT": "NotARealBadge123", "X-SIGNET-NONCE": "abc" }, body: JSON.stringify({ items: [{ sku: "bread", qty: 1 }] }) });
    expect(r.status).toBe(403);
    expect((await s.teenAgent.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }])).status).toBe("denied");
    const m = snap(s);
    expect(m.turnedAway[0]).toMatchObject({ buyer: "NotARealBadge123" });
    expect(m.turnedAway[0].reasons).toContain("buyer_not_verified");
    // The teen's agent was quoted, then refused at payment: its owner cannot prove 18+.
    const teen = m.orders.find((o) => o.buyer === s.teenBadge)!;
    expect(teen.status).toBe("refused");
    expect(teen.reasons).toContain("age_over_18_not_proven");
    expect(m.today.refused).toBe(2);
  });

  it("works from the ledger alone: refund amounts are on the ledger; old quotes are not completed", () => {
    const l = new AuditLedger();
    l.append({ type: "request", actor: "SHOP", orderId: "o1", data: { buyer: "KIT", total: "6400000", asset: "USDR", categories: ["groceries"] } });
    l.append({ type: "payment_settled", actor: "SHOP", orderId: "o1", data: { amount: "6400000", asset: "USDR", txHash: "aa", buyer: "KIT", direction: "in" } });
    l.append({ type: "clearing", actor: "SHOP", orderId: "o1", data: { state: "refunded", ref: "bb", refund: "3200000", by: "merchant", provisionalUntil: new Date(0).toISOString() } });
    l.append({ type: "request", actor: "SHOP", orderId: "o2", data: { buyer: "KIT", total: "1", asset: "USDR", categories: [] } });
    const later = new Date(Date.now() + QUOTE_ABANDONED_AFTER_MS + 1000);
    const m = merchantSnapshot({ entries: l.all, asset: "USDR" }, later);
    expect(m.orders.find((o) => o.orderId === "o1")).toMatchObject({ status: "refunded", refund: { amount: "3200000", tx: "bb" }, finality: "final", items: [] });
    expect(m.orders.find((o) => o.orderId === "o2")!.status).toBe("not_completed");
    expect(m.today).toMatchObject({ sales: "6400000", refunds: "3200000", net: "3200000" });
    expect(m.ledger).toMatchObject({ entries: 4, unanchored: 4 });
  });
});

describe("merchant console over HTTP (the one app, offline)", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());

  type MState = { orders: { orderId: string; status: string; refund?: { amount?: string; tx?: string } }[]; today: { sales: string; refunds: string }; openComplaints: number; merchant: { name: string; identity?: { verified: boolean; business: boolean; legalName?: string } }; readOnly: boolean; chainVerified: boolean };

  it("shows the purchases and the short-delivery refund the owner's tasks made", async () => {
    app = await mockApp(0);
    const a = app;
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(a.url)).text())![1];
    const post = (p: string, body: unknown = {}) => fetch(a.url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body) });
    const owner = async () => (await (await fetch(a.url + "/api/state")).json()) as { busy: boolean; approvals: { id: string; card?: { kind: string } }[] };
    const until = async <T>(get: () => Promise<T>, ok: (x: T) => boolean) => {
      const end = Date.now() + 8000;
      for (;;) {
        const x = await get();
        if (ok(x)) return x;
        if (Date.now() > end) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await post("/api/tasks/groceries");
    await until(owner, (x) => !x.busy);
    await post("/api/tasks/short");
    const card = await until(owner, (x) => x.approvals.some((c) => c.card?.kind === "refund"));
    await post(`/api/approvals/${card.approvals[0].id}`, { approved: true });
    await until(owner, (x) => !x.busy);

    const m = (await (await fetch(a.merchant.url + "/api/state")).json()) as MState;
    expect(m.orders.map((o) => o.status)).toEqual(["refunded", "paid"]);
    expect(m.today).toMatchObject({ sales: String(4_300_000 + 6_400_000), refunds: "3200000" });
    expect(m.orders[0].refund).toMatchObject({ amount: "3200000" });
    expect(m.merchant).toMatchObject({ name: "FreshMart", identity: { verified: true, business: true, legalName: "FreshMart Groceries Ltd" } });
    expect(m.readOnly).toBe(true);
    expect(m.chainVerified).toBe(true);

    // The receipt link: signed receipt, pending until the ledger batch holding it is anchored.
    const r = await fetch(`${a.merchant.url}/receipts/${m.orders[1].orderId}`);
    expect(r.status).toBe(202);
    expect(((await r.json()) as { receipt: { paid: string } }).receipt.paid).toBe("4300000");
    expect((await fetch(`${a.merchant.url}/receipts/ord_nope`)).status).toBe(404);
  });

  it("is read-only, sends a strict CSP, and its page script is valid JavaScript", async () => {
    app = await mockApp(0);
    const res = await fetch(app.merchant.url);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("<title>Signet · FreshMart</title>");
    const js = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(js)).not.toThrow();
    expect((await fetch(app.merchant.url + "/api/state", { method: "POST" })).status).toBe(404);
  });

  it("escapes what agents send: names and reasons never become markup", async () => {
    const l = new AuditLedger();
    l.append({ type: "request", actor: "SHOP", orderId: "o1", data: { buyer: "<img src=x onerror=alert(1)>", total: "1", asset: "USDR", categories: ["<b>x</b>"] } });
    const c = new MerchantConsole({ name: "<script>x</script>", badge: "B", network: "test", decimals: 6, asset: "USDR", ledger: () => l });
    const url = await c.start(0);
    try {
      const html = await (await fetch(url)).text();
      expect(html).not.toContain("<script>x</script>");
      expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
      // The data reaches the page as JSON and is escaped by the page's own esc() before it is drawn.
      const s = (await (await fetch(url + "/api/state")).json()) as { orders: { buyer: string }[] };
      expect(s.orders[0].buyer).toBe("<img src=x onerror=alert(1)>");
    } finally {
      c.close();
    }
  });
});

describe("merchant console: holds and negotiation", () => {
  let s: Awaited<ReturnType<typeof buildMockScenario>> | undefined;
  afterEach(() => s?.close());
  const snap = () => merchantSnapshot({ entries: s!.merchantLedger.all, privateRecord: (seq) => s!.merchantLedger.privateRecord(seq), clearing: s!.shopView().clearing(), asset: "USDR" });

  it("a hold is not a sale until captured; then only what was captured counts", async () => {
    s = await buildMockScenario({ clearing: { payOnDelivery: true, shortDeliver: ["eggs"] } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }])) as { receipt: { orderId: string } };
    expect(snap().today.sales).toBe("0");
    expect(snap().orders.find((x) => x.orderId === o.receipt.orderId)?.hold).toEqual({ held: USDR(6.4).toString() });
    await s.kit.settleDelivery(o.receipt.orderId);
    expect(snap().today.sales).toBe(USDR(3.2).toString());
    expect(snap().orders.find((x) => x.orderId === o.receipt.orderId)?.hold).toMatchObject({ captured: USDR(3.2).toString(), released: USDR(3.2).toString() });
  });

  it("a negotiated quote shows as negotiated (not abandoned); the new order carries its discount", async () => {
    s = await buildMockScenario({ negotiation: { floorBps: 9000, openingBps: 8500 } });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 5 }])) as { receipt: { orderId: string; paid: string } };
    const orders = snap().orders;
    const replaced = orders.filter((x) => x.status === "negotiated");
    expect(replaced).toHaveLength(1);
    expect(replaced[0].negotiation?.price).toBe(o.receipt.paid);
    expect(orders.find((x) => x.orderId === o.receipt.orderId)).toMatchObject({ status: "paid", discount: (USDR(16) - BigInt(o.receipt.paid)).toString() });
  });
});
