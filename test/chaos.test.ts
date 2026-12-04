import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

/**
 * Chaos: parts of the system fail mid-flight. Payments must never be made twice, refusals must say why,
 * and a failed check must never count as a pass.
 */
describe("chaos", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("the witness goes offline: payments continue, checkpoints are marked unwitnessed, and a strict buyer stops", async () => {
    s = await buildMockScenario({ witness: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect(s.shopLog!.latest!.witnessed).toBe(true);
    // The witness disappears: every add-checkpoint now fails at the network.
    s.witness!.addCheckpoint = async () => Promise.reject(new Error("ECONNREFUSED"));
    // The merchant settles anyway (the log never blocks a payment) but its next checkpoint is unwitnessed.
    const shopBefore = s.world.balance(s.shop.address, "USDR");
    const r = await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }]);
    // Kit requires a witnessed log, and the checkpoint it sees at quote time is still the witnessed one,
    // so this purchase goes through; the one after it meets an unwitnessed checkpoint and is refused.
    expect(r.status).toBe("paid");
    await new Promise((res) => setTimeout(res, 20));
    expect(s.shopLog!.latest!.witnessed).toBe(false);
    const next = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 1 }]);
    expect(next.status).toBe("denied");
    expect((next as { reasons: string[] }).reasons).toContain("log_unwitnessed");
    expect(s.world.balance(s.shop.address, "USDR")).toBe(shopBefore + 1_800_000n);
  });

  it("the chain fails during settlement: the buyer keeps the spend held, and the order is never paid twice", async () => {
    s = await buildMockScenario();
    // Break settlement for the next call only, from inside the mock chain.
    const transfers = s.world.transfers;
    const realSet = transfers.set.bind(transfers);
    let broken = true;
    transfers.set = (k, v) => {
      if (broken) {
        broken = false;
        throw new Error("node connection reset during settlement");
      }
      return realSet(k, v);
    };
    const before = s.world.balance(s.kitAccount.address, "USDR");
    const r = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(r.status).toBe("denied");
    // Nothing moved on chain, and the buyer did not treat a failed settlement as a payment.
    expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before);
    expect(s.kitLedger.all.some((e) => e.type === "payment_settled")).toBe(false);
    // The same order cannot be retried into a double payment; a fresh order works.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect(s.world.balance(s.kitAccount.address, "USDR")).toBe(before - 2_500_000n);
  });
});
