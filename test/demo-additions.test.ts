import { afterEach, describe, expect, it } from "vitest";
import { mockApp, type SignetApp } from "../src/app/app.js";
import { bigPurchase, strongCase, strongFor } from "../src/core/consent.js";

/** Demo additions: a lookalike shop refused live, and a big purchase that needs the wallet and the ID app. */
describe("demo additions (offline app)", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());

  type State = { approvals: { id: string; card?: { kind: string; step?: { n: number; of: number } } }[]; activity: { text: string }[]; busy: boolean; orders: { status: string }[] };
  const client = async (a: SignetApp) => {
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(a.url)).text())![1];
    const post = (p: string, body: unknown = {}) => fetch(a.url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body) });
    const state = async () => (await (await fetch(a.url + "/api/state")).json()) as State;
    return { post, state };
  };

  it("the lookalike FreshMart is refused before anything is signed", async () => {
    app = await mockApp(0);
    const c = await client(app);
    const before = app.backend.ledger().all.length;
    expect((await c.post("/api/tasks/lookalike")).status).toBe(200);
    let s = await c.state();
    for (const end = Date.now() + 8000; (s.busy || !s.activity.length) && Date.now() < end; s = await c.state()) await new Promise((r) => setTimeout(r, 25));
    expect(s.activity[0].text).toMatch(/^Refused the lookalike FreshMart: .+\. Nothing was signed and no money moved\.$/);
    expect(s.approvals).toEqual([]);
    const mine = app.backend.ledger().all.slice(before);
    expect(mine.some((e: { type: string; data?: Record<string, unknown> }) => e.type === "counterparty_check" && e.data?.ok === false)).toBe(true);
    expect(mine.some((e: { type: string }) => e.type === "payment_signed" || e.type === "payment_settled")).toBe(false);
  });

  it("champagne is a big purchase: the wallet first, then a verified person, then it pays", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/champagne");
    const seen: string[] = [];
    let s = await c.state();
    for (const end = Date.now() + 10000; (s.busy || !s.activity.length) && Date.now() < end; s = await c.state()) {
      const a = s.approvals[0];
      if (a) {
        seen.push(a.card?.step ? `${a.card.kind} ${a.card.step.n}/${a.card.step.of}` : String(a.card?.kind));
        await c.post(`/api/approvals/${a.id}`, { approved: true });
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(seen).toContain("payment 1/2");
    expect(seen).toContain("person 2/2");
    expect(s.activity[0].text).toMatch(/^Paid 45\.00 USDR/);
  });

  it("the page offers both tasks, and previews champagne as needing you", async () => {
    app = await mockApp(0);
    const tasks = ((await (await fetch(app.url + "/api/state")).json()) as { tasks: { id: string }[] }).tasks.map((t) => t.id);
    expect(tasks).toEqual(expect.arrayContaining(["champagne", "lookalike"]));
    expect(app.backend.previewTask!("champagne")).toMatchObject({ supported: true, decision: "consent", strong: true });
    expect(app.backend.previewTask!("eggs7")).toMatchObject({ decision: "consent", strong: false });
  });
});

describe("big purchases", () => {
  it("more than twice the one-payment limit is a strong case; refunds never are", () => {
    expect(bigPurchase({ reasons: ["per_payment_limit_exceeded"], amount: 45n }, 20n)).toBe(true);
    expect(bigPurchase({ reasons: ["per_payment_limit_exceeded"], amount: 40n }, 20n)).toBe(false);
    expect(bigPurchase({ reasons: ["delivery_shortfall"], amount: 45n }, 20n)).toBe(false);
    const when = strongFor({ perPaymentLimit: "20" });
    expect(when({ reasons: ["per_payment_limit_exceeded"], amount: 22n })).toBe(false);
    expect(when({ reasons: ["daily_limit_exceeded"], amount: 1n })).toBe(strongCase({ reasons: ["daily_limit_exceeded"] }));
  });
});

describe("progress steps name the Concordium part and link the payment", () => {
  it("the paid step links to the explorer; the approval links its anchored request", async () => {
    const { progressOf } = await import("../src/owner/progress.js");
    const ts = new Date().toISOString();
    const e = (seq: number, type: string, data: Record<string, unknown>) => ({ seq, ts, type, actor: "a", orderId: "o1", data }) as never;
    const p = progressOf({ task: "t", since: ts, ended: ts, ok: true }, [
      e(1, "counterparty_check", { ok: true, brand: "FreshMart", ownerKind: "business" }),
      e(2, "consent_result", { approved: true, verifiedPerson: true, requestAnchorTx: "aa" }),
      e(3, "payment_settled", { amount: "4300000", asset: "EUDemo", txHash: "bb" }),
    ], { decimals: 6, waitingForOwner: false, explorer: (tx) => `https://x/tx/${tx}` });
    expect(p.steps.map((s) => [s.chip, s.link])).toEqual([
      ["Agent Registry + business ID", undefined],
      ["Verify & Access + ID app", "https://x/tx/aa"],
      ["Token transfer, fee sponsored", "https://x/tx/bb"],
    ]);
  });
});
