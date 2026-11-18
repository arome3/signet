import { afterEach, describe, expect, it } from "vitest";
import { ownerSnapshot } from "../src/owner/snapshot.js";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { SignetBuyer } from "../src/buyer/agent.js";
import { AutoConsent } from "../src/core/consent.js";
import { generateHolderKey } from "../src/core/credential.js";
import { checkDelegationChain, effectiveMandate, signDelegation, wideningIssues, type Delegation } from "../src/core/delegation.js";
import { AuditLedger } from "../src/core/ledger.js";
import { mandateHash } from "../src/core/mandate.js";
import { checkSpendProof } from "../src/core/spendproof.js";

/**
 * Kit hires a sub-agent, Scout, with a slice of Ada's authority: 15 USDR a day, groceries only. Merchants
 * verify the chain, count one budget across Kit's and Scout's accounts from chain, and obey Ada's Stop.
 */
describe("delegation to sub-agents, end to end", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  const build = (depth = 1) => buildMockScenario({ credential: true, spendProof: true, mandate: depth ? { maxDelegationDepth: depth } : {} });

  async function hireScout(sc: Scenario, change: Partial<Delegation> = {}, opts: { approve?: boolean; signer?: string; lyingReader?: boolean } = {}) {
    const acct = sc.world.createAccount("agent");
    const badge = sc.world.registerAgent(sc.ada.address, { agentWallet: acct.address });
    sc.world.mint(acct.address, "USDR", USDR(40));
    const key = generateHolderKey();
    const root = sc.signedMandate.mandate;
    const d: Delegation = {
      v: 1,
      parent: mandateHash(root),
      delegator: sc.kitBadge,
      delegate: badge,
      holderKey: key.publicKey,
      perPaymentLimit: USDR(10).toString(),
      dailyLimit: USDR(15).toString(),
      hardLimit: USDR(20).toString(),
      allowedCategories: ["groceries"],
      blockedCategories: root.blockedCategories,
      consentCategories: root.consentCategories,
      merchants: [],
      maxDepth: 0,
      spendFrom: { nonce: sc.world.nextNonce(acct.address).toString(), height: sc.world.height.toString() },
      validUntil: root.validUntil,
      ...change,
    };
    const signed = await signDelegation(d, sc.world.prover(opts.signer ?? sc.kitAccount.address));
    const ledger = new AuditLedger();
    const scout = new SignetBuyer({
      badge,
      mandate: sc.signedMandate,
      prover: sc.world.prover(acct.address),
      attributes: sc.world.attributeProver(acct.address),
      rail: sc.world.rail(acct.address),
      registry: sc.world.registry(),
      verifier: sc.world.verifier(),
      consent: new AutoConsent(opts.approve ?? false, sc.world.prover(sc.ada.address)),
      ledger,
      directory: sc.directoryCfg,
      credential: { reader: sc.world.credentialReader(), holderPrivateKey: key.privateKey },
      // A compromised runtime can lie to itself about Kit's spending; merchants read the chain themselves.
      spendReader: opts.lyingReader ? { nextNonce: (x: string) => sc.world.spendReader().nextNonce(x), accountTx: async (h: string) => { const t = await sc.world.spendReader().accountTx(h); return t && { ...t, transfers: [] }; } } : sc.world.spendReader(),
      delegation: { chain: [signed], ancestorSpendProofs: async () => [(await sc.kit.ownSpendProof())!] },
    });
    return { scout, acct, badge, ledger };
  }

  const reasons = (o: unknown) => (o as { reasons?: string[] }).reasons ?? [];

  it("the sub-agent buys within its slice; the merchant verified the chain", async () => {
    s = await build();
    const { scout, ledger } = await hireScout(s);
    const o = await scout.purchase(s.shopUrl, [{ sku: "bread", qty: 2 }]);
    expect(o.status).toBe("paid");
    expect(ownerSnapshot(ledger.all, s.signedMandate).orders[0]).toMatchObject({ status: "paid", delegated: 1 });
  });

  it("its slice is narrower than Kit's: a category outside it, or an amount over its limit, goes to the owner", async () => {
    s = await build();
    const { scout } = await hireScout(s);
    const wine = await scout.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }]);
    expect(wine.status).toBe("denied");
    expect(reasons(wine)).toContain("category_not_preapproved:alcohol");
    const eggs = await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 4 }]); // 12.80 > 10 per payment
    expect(eggs.status).toBe("denied");
    expect(reasons(eggs)).toContain("per_payment_limit_exceeded");
  });

  it("one budget: Kit's spending counts toward the owner's daily limit when Scout pays", async () => {
    s = await build();
    const { scout } = await hireScout(s);
    // Kit spends 45 of Ada's 50 a day (champagne needs her approval; the scenario approves Kit's).
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }])).status).toBe("paid");
    // Scout's 6.40 is inside its own 15, but 45 + 6.40 is over Ada's 50: the owner is asked, and says no.
    const o = await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    expect(o.status).toBe("denied");
    expect(reasons(o)).toContain("daily_limit_exceeded");
  });

  it("a sub-agent that lies to itself about the shared budget is still stopped by the merchant", async () => {
    s = await build();
    const { scout } = await hireScout(s, {}, { lyingReader: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }])).status).toBe("paid");
    const o = await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    expect(o.status).toBe("denied");
    expect(reasons(o)).toContain("approval_required"); // FreshMart counted Kit's 45 from chain: over Ada's 50
    const why = s.merchantLedger.all.map((e) => e.data.reasons).filter(Array.isArray).flat();
    expect(why).toContain("approval_required");
  });

  it("the owner's Stop cuts off the sub-agent too", async () => {
    s = await build();
    const { scout } = await hireScout(s);
    s.stopKit();
    const o = await scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("denied");
    expect(reasons(o)).toContain("credential_revoked");
  });

  it("refused: a link that widens the parent, an owner who never allowed delegation, a link not signed by Kit", async () => {
    s = await build();
    const wide = await hireScout(s, { dailyLimit: USDR(60).toString() });
    expect(reasons(await wide.scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("delegation_widens:dailyLimit:0");
    const forged = await hireScout(s, {}, { signer: s.ada.address });
    expect(reasons(await forged.scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("delegation_bad_signature:0");
    s.close();
    s = await build(0);
    const notAllowed = await hireScout(s);
    expect(reasons(await notAllowed.scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("delegation_widens:maxDepth:0");
  });
});

describe("delegation rules", () => {
  const root = { version: 1 as const, agent: "KIT-BADGE", owner: "ADA-ACCOUNT", asset: "USDR", perPaymentLimit: "20", dailyLimit: "50", hardLimit: "200", allowedCategories: [], blockedCategories: ["tobacco"], consentCategories: [], merchantPolicy: { requireVerifiedBadge: true, requireBusinessOwner: true, allowlist: [] }, maxDelegationDepth: 2, validUntil: "2099-01-01T00:00:00.000Z" };
  const link = (x: Partial<Delegation> = {}): Delegation => ({ v: 1, parent: "p", delegator: "KIT-BADGE", delegate: "SCOUT-BADGE", holderKey: "ab".repeat(32), perPaymentLimit: "10", dailyLimit: "15", hardLimit: "20", allowedCategories: ["groceries"], blockedCategories: ["tobacco"], consentCategories: [], merchants: [], maxDepth: 0, spendFrom: { nonce: "1", height: "1" }, validUntil: "2098-01-01T00:00:00.000Z", ...x });

  it("authority only narrows", () => {
    expect(wideningIssues(root as never, link())).toEqual([]);
    expect(wideningIssues(root as never, link({ blockedCategories: [] }))).toContain("delegation_widens:blockedCategories");
    expect(wideningIssues(root as never, link({ maxDepth: 2 }))).toContain("delegation_widens:maxDepth");
    expect(wideningIssues(root as never, link({ validUntil: "2100-01-01T00:00:00.000Z" }))).toContain("delegation_widens:validUntil");
    const e = effectiveMandate(root as never, [link()]);
    expect([e.agent, e.perPaymentLimit, e.dailyLimit, e.allowedCategories, e.maxDelegationDepth]).toEqual(["SCOUT-BADGE", "10", "15", ["groceries"], 0]);
  });

  it("a chain checker that cannot verify a badge refuses (fail closed)", async () => {
    const r = await checkDelegationChain({ ...root, spendFrom: { nonce: "1", height: "1" } } as never, [{ delegation: link(), signature: {} as never }], {
      payer: "SCOUT-BADGE",
      badges: async (b) => ({ badge: b, network: "x", found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: [] }),
      verifier: { verify: async () => false } as never,
    });
    expect(r.issues).toEqual(["delegation_root_agent_unverified"]);
  });

  it("funding a sub-agent is not spending (no double count)", async () => {
    const reader = {
      nextNonce: async () => 2n,
      accountTx: async (h: string) => ({ sender: "KITACC", blockHeight: 5n, blockTime: Date.now(), transfers: [{ from: "KITACC", to: h === "a".repeat(64) ? "SCOUTACC" : "SHOP", asset: "USDR", amount: "1000000" }] }),
    };
    const r = await checkSpendProof({ v: 1, account: "KITACC", txs: ["a".repeat(64), "b".repeat(64)] }, { account: "KITACC", from: { nonce: "0", height: "1" }, asset: "USDR", internal: ["SCOUTACC"] }, reader);
    expect(r.spentToday).toBe(1_000_000n);
  });
});
