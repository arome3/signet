import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, SHORT_DELIVERY_STEP, type Scenario } from "../demo/scenario.js";
import { checkTrackRecord, computeTrackRecord } from "../src/core/trackrecord.js";
import type { LedgerEntry } from "../src/core/ledger.js";

describe("merchant track record", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  const lastRecord = (sc: Scenario) => [...sc.kitLedger.all].reverse().find((e) => e.type === "counterparty_check" && e.data.trackRecord)?.data.trackRecord as Record<string, unknown> | undefined;

  it("Kit reads FreshMart's record, signed and pinned to its witnessed log, and keeps it with the order", async () => {
    s = await buildMockScenario({ witness: true, clearing: { shortDeliver: ["eggs"] }, trackRecords: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect((await SHORT_DELIVERY_STEP.run(s)).status).toBe("refunded");
    await new Promise((r) => setTimeout(r, 30)); // the merchant publishes its checkpoint after settling
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }])).status).toBe("paid");
    expect(lastRecord(s)).toMatchObject({ ordersPaid: 2, complaints: 1, refundedByMerchant: 1, disputes: 0, pinned: true, witnessed: true, issues: [] });
  });

  it("a record not signed by the merchant is refused when records are required", async () => {
    const forge: typeof fetch = async (input, init) => {
      const r = await fetch(input, init);
      if (!String(input).includes("track-record")) return r;
      const j = (await r.json()) as { record: { complaints: number } };
      return new Response(JSON.stringify({ ...j, record: { ...j.record, complaints: 0, ordersPaid: 9999 } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    s = await buildMockScenario({ witness: true, trackRecords: true, kitFetch: forge });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("denied");
    expect((o as { reasons: string[] }).reasons).toContain("track_record_bad_signature");
  });
});

describe("track record counts", () => {
  const e = (seq: number, type: string, data: Record<string, unknown>, orderId?: string): LedgerEntry => ({ seq, ts: new Date(seq * 1000).toISOString(), type: type as LedgerEntry["type"], actor: "SHOP", orderId, data, prevHash: "", hash: "" });
  const entries = [
    e(0, "payment_settled", { direction: "in" }, "o1"),
    e(1, "payment_settled", { direction: "in" }, "o2"),
    e(2, "payment_settled", { direction: "in" }, "o3"),
    e(3, "clearing", { state: "refunded", by: "merchant" }, "o1"),
    e(4, "clearing", { state: "disputed" }, "o2"),
    e(5, "clearing", { state: "refunded", by: "arbiter" }, "o2"),
    e(6, "clearing", { state: "disputed" }, "o3"),
    e(7, "clearing", { state: "rejected", by: "arbiter" }, "o3"),
  ];

  it("counts orders, complaints, merchant refunds and how the arbiter ruled", () => {
    expect(computeTrackRecord(entries, "SHOP")).toMatchObject({ ordersPaid: 3, complaints: 3, refundedByMerchant: 1, disputes: 2, arbiterForBuyer: 1, arbiterForMerchant: 1 });
  });

  it("pinned to a checkpoint, it counts only the entries the checkpoint covers", () => {
    expect(computeTrackRecord(entries, "SHOP", { size: 4, rootHash: "r", witnessed: true })).toMatchObject({ ordersPaid: 3, complaints: 1 });
  });

  it("a record inconsistent with the log the agent saw is flagged", async () => {
    const verifier = { verify: async () => true } as never;
    const record = { ...computeTrackRecord(entries, "SHOP", { size: 8, rootHash: "A", witnessed: true }) };
    const r = await checkTrackRecord({ record, signature: { account: "X", sig: "00" } }, { merchant: "SHOP", accounts: ["X"], seenLog: { size: 8, rootHash: "B" } }, verifier);
    expect(r.issues).toContain("track_record_log_mismatch");
  });
});
