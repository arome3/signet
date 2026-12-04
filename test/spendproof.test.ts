import { afterEach, describe, expect, it } from "vitest";
import { SignetBuyer } from "../src/buyer/agent.js";
import { AutoConsent } from "../src/core/consent.js";
import { AuditLedger } from "../src/core/ledger.js";
import { checkSpendProof, MAX_SPEND_PROOF_TXS, type AccountTxView, type SpendChainReader } from "../src/core/spendproof.js";
import { buildMockScenario, CATALOG, USDR, type Scenario } from "../demo/scenario.js";

const A = "agentAccount";
const h = (n: number) => n.toString(16).padStart(64, "0");
const day = new Date("2026-11-16T12:00:00Z");

function chain(next: bigint, txs: Record<string, AccountTxView>): SpendChainReader {
  return { nextNonce: async () => next, accountTx: async (x) => txs[x] };
}
const tx = (height: bigint, amount: string, opts: Partial<AccountTxView> = {}): AccountTxView => ({
  sender: A,
  blockHeight: height,
  blockTime: day.getTime(),
  transfers: amount === "0" ? [] : [{ from: A, to: "shop", asset: "USDR", amount }],
  ...opts,
});

describe("spend proof: the chain is the budget counter (unit)", () => {
  const from = { nonce: "10", height: "500" };
  const expected = { account: A, from, asset: "USDR", now: day };

  it("sums every outgoing transfer since the mandate started, today and in total", async () => {
    const r = chain(13n, { [h(1)]: tx(501n, "4000000"), [h(2)]: tx(502n, "0"), [h(3)]: tx(503n, "2000000", { blockTime: Date.parse("2026-11-15T09:00:00Z") }) });
    expect(await checkSpendProof({ v: 1, account: A, txs: [h(1), h(2), h(3)] }, expected, r)).toMatchObject({ issues: [], spentToday: 4_000_000n, spentTotal: 6_000_000n });
  });

  it("refuses a proof that leaves a transaction out (the nonce counts it)", async () => {
    const r = chain(13n, { [h(1)]: tx(501n, "4000000"), [h(2)]: tx(502n, "0"), [h(3)]: tx(503n, "9000000") });
    expect((await checkSpendProof({ v: 1, account: A, txs: [h(1), h(2)] }, expected, r)).issues).toEqual(["spend_proof_incomplete"]);
  });

  it("refuses padding with an old transaction, another account's, or a duplicate", async () => {
    const r = chain(12n, { [h(1)]: tx(501n, "1"), [h(9)]: tx(400n, "1"), [h(8)]: tx(502n, "1", { sender: "someoneElse" }) });
    expect((await checkSpendProof({ v: 1, account: A, txs: [h(1), h(9)] }, expected, r)).issues).toEqual(["spend_proof_foreign_tx"]);
    expect((await checkSpendProof({ v: 1, account: A, txs: [h(1), h(8)] }, expected, r)).issues).toEqual(["spend_proof_foreign_tx"]);
    expect((await checkSpendProof({ v: 1, account: A, txs: [h(1), h(1)] }, expected, r)).issues).toEqual(["spend_proof_duplicate_tx"]);
    expect((await checkSpendProof({ v: 1, account: "other", txs: [] }, expected, r)).issues).toEqual(["spend_proof_wrong_account"]);
  });

  it("fails closed: unreadable chain, unknown tx, malformed or oversized proof", async () => {
    const broken: SpendChainReader = { nextNonce: async () => Promise.reject(new Error("ECONNRESET")), accountTx: async () => undefined };
    expect((await checkSpendProof({ v: 1, account: A, txs: [] }, expected, broken)).issues).toEqual(["spend_proof_unverifiable"]);
    expect((await checkSpendProof({ v: 1, account: A, txs: [h(5)] }, expected, chain(11n, {}))).issues).toEqual(["spend_proof_unverifiable"]);
    expect((await checkSpendProof({ v: 1, account: A, txs: [] }, expected, { ...chain(11n, {}), nextNonce: async () => undefined })).issues).toEqual(["spend_proof_unverifiable"]);
    expect((await checkSpendProof({ v: 1, account: A, txs: ["zz"] }, expected, chain(10n, {}))).issues).toEqual(["spend_proof_malformed"]);
    expect((await checkSpendProof(undefined, expected, chain(10n, {}))).issues).toEqual(["spend_proof_malformed"]);
    const many = Array.from({ length: MAX_SPEND_PROOF_TXS + 1 }, (_, i) => h(i + 1));
    expect((await checkSpendProof({ v: 1, account: A, txs: many }, expected, chain(10n, {}))).issues).toEqual(["spend_proof_too_long"]);
  });
});

describe("spend proof end to end: two shops that never talk", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("the second shop counts what the agent paid the first, from chain", async () => {
    s = await buildMockScenario({ spendProof: true, extraShops: [{ key: "quick", name: "QuickMart", domain: "quickmart.example", catalog: CATALOG }] });
    // 45 USDR at FreshMart (owner approves: over the 20 per-payment limit).
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }])).status).toBe("paid");
    // 12 USDR at QuickMart: 57 > 50 daily, so the owner must be asked, as computed by QuickMart itself.
    const quick = await s.kit.purchase(s.extra.quick.url, [{ sku: "wine", qty: 1 }]);
    expect(quick.status).toBe("paid");
    expect((quick as { consent?: unknown }).consent).toBeTruthy();
  });

  it("an agent that hides its earlier payment from the second shop is refused", async () => {
    s = await buildMockScenario({ spendProof: true, extraShops: [{ key: "quick", name: "QuickMart", domain: "quickmart.example", catalog: CATALOG }] });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 3 }])).status).toBe("paid"); // 36 USDR
    // Same agent, same keys, but a fresh ledger: its spend statement says 0 and its proof lists nothing.
    const forgetful = new SignetBuyer({
      badge: s.kitBadge,
      mandate: s.signedMandate,
      prover: s.world.prover(s.kitAccount.address),
      attributes: s.world.attributeProver(s.kitAccount.address),
      rail: s.world.rail(s.kitAccount.address),
      registry: s.world.registry(),
      verifier: s.world.verifier(),
      consent: new AutoConsent(false, s.world.prover(s.ada.address)),
      ledger: new AuditLedger(),
      directory: s.directoryCfg,
    });
    const r = await forgetful.purchase(s.extra.quick.url, [{ sku: "wine", qty: 1 }]); // 12 more: 48 total, under 50 by its own count
    expect(r.status).toBe("denied");
    expect((r as { reasons: string[] }).reasons).toContain("spend_proof_incomplete");
    expect(s.world.balance(s.extra.quick.account, "USDR")).toBe(0n);
    expect(USDR(1)).toBe(1_000_000n);
  });
});
