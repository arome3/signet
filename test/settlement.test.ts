import type { PaymentRequirements, SettleResponse } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { buildMockScenario } from "../demo/scenario.js";
import { confirmSettlement, retryTransient, settleCheckWasTransient, type TxLookup } from "../src/core/settlement.js";
import type { PaymentRail } from "../src/core/types.js";

/**
 * Found live on 20 Nov 2026: the node answered 502 while the facilitator waited for finality, the payment
 * finalized anyway, and the merchant had been told it failed. An unknown outcome is never "not paid".
 */
const req = { scheme: "exact", network: "ccd:test", asset: "EUDemo", amount: "4300000", payTo: "Shop", maxTimeoutSeconds: 120, extra: { memo: "signet:ab" } } as PaymentRequirements;
const failed: SettleResponse = { success: false, errorReason: "finalization_failed: Received HTTP status code 502", transaction: "aa".repeat(32), network: "ccd:test", payer: "Agent" };
const noSleep = { sleep: async () => {}, attempts: 3 };
const tx = (t: Partial<{ to: string; asset: string; amount: string; memo: string }> = {}) => ({ from: "Agent", to: "Shop", asset: "EUDemo", amount: "4300000", memo: "signet:ab", ...t });

describe("confirming a settlement on chain when the wait for finality fails", () => {
  it("finalized with exactly the asked transfer: paid", async () => {
    let calls = 0;
    const lookup: TxLookup = async () => (++calls < 2 ? { finalized: false } : { finalized: true, transfers: [tx()] });
    expect(await confirmSettlement(failed, req, lookup, noSleep)).toMatchObject({ success: true, transaction: failed.transaction, amount: "4300000" });
    expect(calls).toBe(2);
  });
  it("finalized without it (another payee, amount, token or memo): not paid", async () => {
    for (const t of [{ to: "Other" }, { amount: "1" }, { asset: "CCD" }, { memo: "signet:cd" }]) {
      expect(await confirmSettlement(failed, req, async () => ({ finalized: true, transfers: [tx(t)] }), noSleep)).toMatchObject({ success: false, errorReason: "settlement_failed_on_chain" });
    }
  });
  it("never decided, or the chain cannot be read: unknown, with the transaction, never a plain failure", async () => {
    expect(await confirmSettlement(failed, req, async () => ({ finalized: false }), noSleep)).toMatchObject({ success: false, errorReason: `settlement_unknown:${failed.transaction}` });
    expect(await confirmSettlement(failed, req, async () => Promise.reject(new Error("502")), noSleep)).toMatchObject({ success: false, errorReason: `settlement_unknown:${failed.transaction}` });
  });
  it("leaves successes and failures before submission alone", async () => {
    const ok: SettleResponse = { success: true, transaction: "bb".repeat(32), network: "ccd:test" };
    const rejected: SettleResponse = { success: false, errorReason: "submission_failed: bad", transaction: "", network: "ccd:test" };
    const never: TxLookup = async () => {
      throw new Error("must not be called");
    };
    expect(await confirmSettlement(ok, req, never)).toBe(ok);
    expect(await confirmSettlement(rejected, req, never)).toBe(rejected);
  });
});

describe("end to end: the payment lands but the merchant hears 'unknown', then the chain decides", () => {
  /** FreshMart's facilitator settles for real, but its wait for finality fails: the rail reports unknown. */
  const flaky = (once: { left: number }) => (rail: PaymentRail): PaymentRail => ({
    ...rail,
    async settle(p, r) {
      const s = await rail.settle(p, r);
      if (!s.success || once.left-- <= 0) return s;
      return { success: false, errorReason: `settlement_unknown:${s.transaction}`, transaction: s.transaction, network: s.network, payer: s.payer };
    },
  });

  it("keeps the order open, counts the money, and completes it with a receipt once reconciled", async () => {
    const s = await buildMockScenario({ shopRail: flaky({ left: 1 }) });
    try {
      const before = s.world.balance(s.kitAccount.address, "USDR");
      const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 1 }]);
      expect(o.status).toBe("denied");
      const reasons = (o as { reasons: string[] }).reasons;
      expect(reasons[0]).toBe("payment_outcome_unknown");
      const unknown = s.kitLedger.all.find((e) => e.type === "payment_unknown")!;
      const txHash = String(unknown.data.txHash);
      expect(reasons).toContain(`settlement_unknown:${txHash}`);
      // The money did move; the merchant recorded the transaction, not a refusal.
      expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before - 4_300_000n);
      expect(s.merchantLedger.all.some((e) => e.type === "payment_unknown" && e.data.txHash === txHash)).toBe(true);
      expect(s.merchantLedger.all.some((e) => e.type === "payment_rejected" && e.orderId === unknown.orderId)).toBe(false);

      // A transaction for another order does not complete this one.
      const wrong = await s.kit.reconcile(s.shopUrl, unknown.orderId!, "ff".repeat(32));
      expect(wrong).toEqual({ status: "not_reconciled", reasons: ["not_the_submitted_transaction"] });
      const done = await s.kit.reconcile(s.shopUrl, unknown.orderId!, txHash);
      if (done.status !== "paid") throw new Error(done.reasons.join());
      expect(done.receipt).toMatchObject({ orderId: unknown.orderId, txHash, paid: "4300000", payer: s.kitAccount.address });
      expect(await s.kit.reconcile(s.shopUrl, unknown.orderId!, txHash)).toEqual({ status: "not_reconciled", reasons: ["already_settled"] });

      // The agent's spend proof now lists that payment, so the next purchase passes the merchant's count.
      const next = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 1 }]);
      expect(next.status).toBe("paid");
    } finally {
      s.close();
    }
  }, 30_000);
});

describe("a node that does not answer the re-check before submission (live, 20 Nov 2026)", () => {
  const blip: SettleResponse = { success: false, errorReason: "signature_verification_failed: Received HTTP status code 502", transaction: "", network: "ccd:test", payer: "Agent" };
  const paid: SettleResponse = { success: true, transaction: "cc".repeat(32), network: "ccd:test", payer: "Agent", amount: "4300000" };
  it("is asked again, since nothing was sent", async () => {
    let calls = 0;
    const r = await retryTransient(async () => (++calls < 3 ? blip : paid), settleCheckWasTransient, { sleep: async () => {} });
    expect(r).toBe(paid);
    expect(calls).toBe(3);
  });
  it("gives up after the attempts and stays refused", async () => {
    let calls = 0;
    expect(await retryTransient(async () => (calls++, blip), settleCheckWasTransient, { sleep: async () => {} })).toBe(blip);
    expect(calls).toBe(3);
  });
  it("never retries a real refusal, or anything after submission", () => {
    expect(settleCheckWasTransient({ ...blip, errorReason: "invalid_sender_signature" })).toBe(false);
    expect(settleCheckWasTransient({ ...blip, errorReason: "signature_verification_failed: bad signature" })).toBe(false);
    expect(settleCheckWasTransient({ ...blip, errorReason: "submission_failed: Received HTTP status code 502" })).toBe(false);
    expect(settleCheckWasTransient({ ...blip, transaction: "dd".repeat(32) })).toBe(false);
    expect(settleCheckWasTransient(blip)).toBe(true);
  });
});
