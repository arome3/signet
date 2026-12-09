import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { AuditLedger } from "../src/core/ledger.js";

/**
 * Two Signet agents can pay from one account (live: the owner's external agent pays from Kit's account, as its
 * CIS-8 registration names). Merchants require the spend proof to list every transaction that account sent
 * since the mandate's spendFrom, so each agent must also list the other's. Found live: Kit's proof missed the
 * external agent's payment and FreshMart refused (payment_nonce_not_next).
 */
describe("agents sharing one payer account", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  const otherAgentPaid = (sc: Scenario) => {
    const other = new AuditLedger();
    const tx = sc.world.transfer(sc.kitAccount.address, sc.ada.address, sc.signedMandate.mandate.asset, 1n);
    other.append({ type: "payment_settled", actor: "eip155:84532:0xOTHER", data: { txHash: tx } });
    // Something the other agent logged that this account did not send stays out of the proof.
    other.append({ type: "payment_settled", actor: "eip155:84532:0xOTHER", data: { txHash: sc.world.transfer(sc.ada.address, sc.kitAccount.address, sc.signedMandate.mandate.asset, 1n) } });
    return other;
  };

  it("without the other agent's ledger, the merchant refuses: the proof misses a transaction", async () => {
    s = await buildMockScenario({ credential: true, spendProof: true });
    otherAgentPaid(s);
    const r = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(r.status).toBe("denied");
  });

  it("with it, Kit's proof lists the other agent's payment from the shared account, and the purchase goes through", async () => {
    s = await buildMockScenario({ credential: true, spendProof: true });
    s.kit.sharePayerWith(otherAgentPaid(s));
    const r = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(r.status).toBe("paid");
  });
});
