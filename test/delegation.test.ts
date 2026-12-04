import { afterEach, describe, expect, it } from "vitest";
import { ownerSnapshot } from "../src/owner/snapshot.js";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { SignetBuyer } from "../src/buyer/agent.js";
import { AutoConsent } from "../src/core/consent.js";
import { generateHolderKey } from "../src/core/credential.js";
import { checkDelegationChain, delegationAnchorBytes, delegationHash, effectiveMandate, parseDelegationAnchor, reservations, signDelegation, wideningIssues, type Delegation } from "../src/core/delegation.js";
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

  const build = (depth = 1, approve = true) => buildMockScenario({ credential: true, spendProof: true, approve, mandate: depth ? { maxDelegationDepth: depth } : {} });

  async function hireScout(sc: Scenario, change: Partial<Delegation> = {}, opts: { approve?: boolean; signer?: string; lyingReader?: boolean } = {}) {
    const acct = sc.world.createAccount("agent");
    const badge = sc.world.registerAgent(sc.ada.address, { agentWallet: acct.address });
    sc.world.mint(acct.address, "USDR", USDR(40));
    const key = generateHolderKey();
    const root = sc.signedMandate.mandate;
    const sub = {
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
    // Kit hires Scout properly (signed, and its slice reserved on chain by Kit's account), unless the test
    // plays a compromised Kit: a link signed by someone else, or one Kit's own code refuses (never anchored).
    const viaKit = opts.signer ? undefined : await sc.kit.delegate(sub);
    const signed = viaKit && viaKit.issues.length === 0 ? viaKit.chain.at(-1)! : await signDelegation({ v: 1, parent: mandateHash(root), delegator: sc.kitBadge, ...sub }, sc.world.prover(opts.signer ?? sc.kitAccount.address));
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
    return { scout, acct, badge, ledger, signed };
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

  it("one budget by reservation: Scout's 15 is set aside from Ada's 50 the moment Kit delegates", async () => {
    s = await build(1, false);
    const { scout } = await hireScout(s);
    // Kit has 35 of its own left: 19.20 is fine, a second 19.20 (38.40 + 15 reserved > 50) needs Ada, who says no.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 6 }])).status).toBe("paid");
    const again = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 6 }]);
    expect(again.status).toBe("denied");
    expect(reasons(again)).toContain("daily_limit_exceeded");
    // Scout's slice is its own: it can still spend inside it, whatever Kit did.
    expect((await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 3 }])).status).toBe("paid");
  });

  it("a sub-agent that ignores its own slice is stopped by the merchant (counted from chain)", async () => {
    s = await build(1, false);
    const { scout } = await hireScout(s);
    for (const k of ["spentToday", "reservedToday"]) (scout as unknown as Record<string, () => bigint>)[k] = () => 0n;
    expect((await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 3 }])).status).toBe("paid"); // 9.60 of 15
    const o = await scout.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]); // 16.00 > 15
    expect(o.status).toBe("denied");
    const why = s.merchantLedger.all.map((e) => e.data.reasons).filter(Array.isArray).flat();
    expect(why.some((r) => r === "approval_required" || r === "spend_understated")).toBe(true);
  });

  it("reservation is enforced on chain: Kit cannot delegate what it no longer has, and an unanchored or late link is refused", async () => {
    s = await build(1, false);
    for (let i = 0; i < 2; i++) expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 6 }])).status).toBe("paid"); // 38.40
    // Kit's own code refuses a 15 slice now (38.40 + 15 > 50) ...
    const acct = s.world.createAccount("agent");
    const refused = await s.kit.delegate({ delegate: "X", holderKey: "ab".repeat(32), perPaymentLimit: USDR(10).toString(), dailyLimit: USDR(15).toString(), hardLimit: USDR(20).toString(), allowedCategories: ["groceries"], blockedCategories: ["tobacco"], consentCategories: [], merchants: [], maxDepth: 0, spendFrom: { nonce: "0", height: s.world.height.toString() }, validUntil: s.signedMandate.mandate.validUntil });
    expect(refused.issues).toEqual(["delegation_exceeds_budget_left"]);
    void acct;
    // ... and a compromised Kit that signs one anyway, unanchored, gets its sub-agent refused by merchants.
    const late = await hireScout(s);
    expect(reasons(await late.scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("delegation_not_reserved:0");
    // Even anchored on chain by Kit's account, a slice that did not fit at that point in Kit's history is invalid.
    const link = late.signed.delegation;
    const tx = (await s.world.anchorSink(s.kitAccount.address).register(delegationAnchorBytes(link))).txHash;
    s.kitLedger.append({ type: "delegation", actor: s.kitBadge, data: { txHash: tx, delegation: delegationHash(link), daily: link.dailyLimit, until: link.validUntil } });
    expect(reasons(await late.scout.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]))).toContain("delegation_not_reserved:0");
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

describe("reservation rule (core/delegation.ts; formal/Signet.tla reserve mode)", () => {
  const day = (h: number) => Date.parse("2026-11-18T00:00:00Z") + h * 3_600_000;
  const anchor = (h: string, daily: string, until = "2026-11-30T00:00:00.000Z") => ({ h: h.repeat(64).slice(0, 64), daily, until });
  const now = new Date(day(20));

  it("valid while the slice fits at its point in the delegator's history; reserved today is the sum of valid ones", () => {
    const r = reservations([{ anchor: anchor("a", "15"), time: day(1), spentThatDayBefore: 10n }, { anchor: anchor("b", "20"), time: day(2), spentThatDayBefore: 10n }], 50n, now);
    expect([...r.valid.keys()]).toEqual([anchor("a", "15").h, anchor("b", "20").h]);
    expect(r.reservedToday).toBe(35n);
  });

  it("a slice that no longer fits (own spending + earlier slices) is invalid and reserves nothing", () => {
    const r = reservations([{ anchor: anchor("a", "15"), time: day(1), spentThatDayBefore: 0n }, { anchor: anchor("b", "20"), time: day(3), spentThatDayBefore: 20n }], 50n, now);
    expect(r.valid.has(anchor("b", "20").h)).toBe(false); // 20 spent + 15 reserved + 20 > 50
    expect(r.reservedToday).toBe(15n);
  });

  it("order is chain order, not the order given; expired slices reserve nothing today", () => {
    const r = reservations([{ anchor: anchor("b", "40"), time: day(2), spentThatDayBefore: 0n }, { anchor: anchor("a", "15"), time: day(1), spentThatDayBefore: 0n }], 50n, now);
    expect(r.valid.has(anchor("a", "15").h)).toBe(true);
    expect(r.valid.has(anchor("b", "40").h)).toBe(false); // 15 + 40 > 50, and a came first
    const old = reservations([{ anchor: anchor("c", "15", "2026-11-17T00:00:00.000Z"), time: day(-48), spentThatDayBefore: 0n }], 50n, now);
    expect(old.reservedToday).toBe(0n);
  });

  it("anchor bytes round-trip, stay under RegisterData's 256 bytes, and junk is not an anchor", () => {
    const d = { v: 1 as const, parent: "p", delegator: "K", delegate: "S", holderKey: "ab".repeat(32), perPaymentLimit: "10000000", dailyLimit: "15000000", hardLimit: "20000000", allowedCategories: [], blockedCategories: [], consentCategories: [], merchants: [], maxDepth: 0, spendFrom: { nonce: "1", height: "1" }, validUntil: "2026-12-31T00:00:00.000Z" };
    const b = delegationAnchorBytes(d);
    expect(b.length).toBeLessThanOrEqual(256);
    expect(parseDelegationAnchor(b)).toEqual({ h: delegationHash(d), daily: "15000000", until: "2026-12-31T00:00:00.000Z" });
    expect(parseDelegationAnchor(new TextEncoder().encode("signet-delegation:{\"h\":\"x\"}"))).toBeUndefined();
    expect(parseDelegationAnchor(new Uint8Array([0xff, 0xfe]))).toBeUndefined();
  });
});
