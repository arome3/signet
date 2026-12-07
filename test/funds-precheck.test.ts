import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { progressOf } from "../src/owner/progress.js";

describe("an agent that cannot pay (live 7 Dec: Moss had 3.10 EUDemo left)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("refuses before asking the owner, and names the reason", async () => {
    let asked = 0;
    s = await buildMockScenario({ approve: () => (asked++, true) });
    (s.kit as any).cfg.rail.fundsIssue = async () => "asset_insufficient_funds";
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 7 }]);
    expect(o.status).toBe("denied");
    expect(o.status === "denied" && o.reasons).toEqual(["asset_insufficient_funds"]);
    expect(asked).toBe(0);
    const r = s.kitLedger.all.filter((e) => e.type === "payment_rejected").at(-1)!;
    expect(r.data).toMatchObject({ reasons: ["asset_insufficient_funds"], before: "approval" });
    expect(s.kitLedger.all.some((e) => e.type === "consent_requested")).toBe(false);
    // The owner page's live card says it in words.
    const p = progressOf({ task: "Buy 7 boxes of eggs", since: new Date(0).toISOString(), ended: new Date().toISOString() }, s.kitLedger.all, { decimals: 6, waitingForOwner: false });
    expect(p.steps.at(-1)).toEqual({ text: "Not paid: the agent's account does not have enough money for it (top it up). No money moved.", state: "bad" });
  });
});

describe("live progress card", () => {
  const e = (seq: number, type: string, data: Record<string, unknown> = {}) => ({ seq, ts: new Date(1000 + seq * 1000).toISOString(), type, actor: "K", orderId: "ord_1", data, prevHash: "", hash: "" }) as any;
  const run = { task: "Buy 7 boxes of eggs", since: new Date(1000).toISOString() };
  const at = (entries: any[], waitingForOwner = false) => progressOf(run, entries, { decimals: 6, waitingForOwner }).steps.at(-1);

  it("says what happens in the quiet stretches: writing the approval request, waiting for you, waiting for finality", () => {
    const base = [e(1, "request", { total: "22400000", asset: "EUDemo" }), e(2, "counterparty_check", { ok: true, brand: "FreshMart" }), e(3, "mandate_check", { decision: "consent", reasons: ["per_payment_limit_exceeded"] }), e(4, "consent_requested")];
    expect(at([])).toEqual({ text: "Finding the shop and its prices", state: "now" });
    expect(at(base)?.text).toMatch(/^Writing your approval request on Concordium/);
    expect(at(base, true)).toEqual({ text: "Waiting for you: your approval is just below", state: "you" });
    const paying = [...base, e(5, "consent_result", { approved: true }), e(6, "payment_signed", { amount: "22400000", asset: "EUDemo" })];
    expect(at(paying)?.text).toBe("FreshMart is checking the payment, then Concordium confirms it (10 to 30 seconds)");
    const p = progressOf({ ...run, ended: new Date(9000).toISOString(), result: "Paid", ok: true }, [...paying, e(7, "payment_settled", { amount: "22400000", asset: "EUDemo" }), e(8, "delivery", { receiptOk: true })], { decimals: 6, waitingForOwner: false });
    expect(p.steps.map((x) => x.state)).toEqual(["done", "done", "done", "done", "done", "done"]);
    expect(p.orderId).toBe("ord_1");
  });
});

describe("intent and fix", () => {
  const e = (seq: number, type: string, data: Record<string, unknown> = {}) => ({ seq, ts: new Date(1000 + seq * 1000).toISOString(), type, actor: "K", orderId: "ord_2", data, prevHash: "", hash: "" }) as any;
  const run = { task: "Buy 7 boxes of eggs", taskId: "eggs7", since: new Date(1000).toISOString() };
  const opts = { decimals: 6, waitingForOwner: false };
  const head = [e(1, "request", { total: "22400000", asset: "EUDemo" }), e(2, "counterparty_check", { ok: true, brand: "FreshMart" })];

  it("says the price, the shop and what the rules mean, before the owner is asked", () => {
    expect(progressOf(run, head, opts).intent).toEqual({ amount: "22.40 EUDemo", shop: "FreshMart" });
    const p = progressOf(run, [...head, e(3, "mandate_check", { decision: "consent", reasons: ["per_payment_limit_exceeded"], projected: "49100000" })], opts);
    expect(p.intent).toEqual({ amount: "22.40 EUDemo", shop: "FreshMart", expect: "ask", why: "over the per-payment limit", todayAfter: "49.10" });
  });

  it("offers a top-up when the agent ran dry, a retry when Concordium did not answer, nothing when the owner declined", () => {
    const ended = { ...run, ended: new Date(9000).toISOString(), ok: false, result: "Refused" };
    expect(progressOf(ended, [...head, e(3, "payment_rejected", { reasons: ["asset_insufficient_funds"], before: "approval" })], opts).fix).toBe("topup");
    expect(progressOf(ended, [...head, e(3, "payment_rejected", { reasons: ["spend_proof_unverifiable", "payment_invalid:token_decimals_lookup_failed"] })], opts).fix).toBe("retry");
    expect(progressOf(ended, [...head, e(3, "consent_result", { approved: false, method: "concordium-wallet" })], opts).fix).toBeUndefined();
    expect(progressOf({ ...ended, ok: true }, [...head, e(3, "payment_rejected", { reasons: ["asset_insufficient_funds"] })], opts).fix).toBeUndefined();
  });
});
