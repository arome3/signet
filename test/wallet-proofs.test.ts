import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/canonical.js";
import { checkApproval, consentText, WalletConsent } from "../src/core/consent.js";
import { ageSpec, approvalContext, checkAgeRequest, checkCompanyProof, checkWalletApproval, companySpec, orderResource, pastDate, provesAgeAtLeast, readRequest } from "../src/core/proofs.js";
import type { ConsentRequest, ConsentResult } from "../src/core/types.js";
import { MOCK_IDP, MockWorld } from "../src/mock/world.js";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";

const CHAMPAGNE = [{ sku: "champagne", qty: 1 }]; // 45: over the per-payment limit, needs Ada
const WINE = [{ sku: "wine", qty: 1 }]; // 18+

function order(world: MockWorld, owner: string, over: Partial<ConsentRequest> = {}): ConsentRequest {
  return { orderId: "ord_1", orderHash: "a".repeat(64), agent: "MockKit", owner, merchantBadge: "MockShop", merchantName: "FreshMart", amount: USDR(45), asset: "USDR", summary: "1x Champagne", reasons: ["per_payment_limit_exceeded"], ...over };
}
const expectedOf = (r: ConsentRequest) => ({ owner: r.owner, agent: r.agent, orderHash: r.orderHash, merchant: r.merchantBadge, amount: r.amount.toString(), asset: r.asset });

describe("age statements (Concordium date ranges)", () => {
  it("proves age >= N exactly when dob is before today minus N years plus one day", () => {
    const now = new Date("2026-11-15T12:00:00Z");
    expect(pastDate(18, 1, now)).toBe("20081116");
    const s = [{ type: "AttributeInRange" as const, attributeTag: "dob", lower: "18000101", upper: pastDate(18, 1, now) }];
    expect(provesAgeAtLeast(s, 18, now)).toBe(true);
    expect(provesAgeAtLeast(s, 19, now)).toBe(false);
    expect(provesAgeAtLeast(s, 18, new Date("2027-01-01T00:00:00Z"))).toBe(true); // still true later
    expect(provesAgeAtLeast([{ ...s[0], attributeTag: "idDocExpiresAt" }], 18, now)).toBe(false);
  });

  it("refuses malformed or oversized requests", () => {
    expect(readRequest(undefined)).toBeUndefined();
    expect(readRequest({ context: { given: [] }, subjectClaims: Array(9).fill({ source: [], statements: [], issuers: [] }) })).toBeUndefined();
    expect(readRequest({ context: { given: [{ label: "ContextString", context: "a" }, { label: "ContextString", context: "b" }] }, subjectClaims: [] })?.contextString).toBeUndefined();
  });
});

describe("owner approval in the owner's wallet", () => {
  it("binds the approval to one order: context = hash of the approval, resource = the order", async () => {
    const world = new MockWorld();
    const ada = world.createAccount("human", { dob: "1990-01-01" });
    const wallet = world.wallet(ada.address);
    const r = order(world, ada.address);
    const c = await new WalletConsent(world.proofRequester(ada.address), wallet, { issuers: [MOCK_IDP.human] }).request(r);
    expect(c).toMatchObject({ approved: true, method: "concordium-wallet", textHash: sha256Hex(consentText(r)) });
    expect(c.requestAnchorTx).toMatch(/^[0-9a-f]{64}$/);
    expect(wallet.shown[0].text).toBe(consentText(r)); // what the owner sees is what is bound
    const v = readRequest(c.wallet!.request)!;
    expect(v.resourceId).toBe(orderResource(r.orderHash));
    expect(v.contextString).toBe(approvalContext({ ...r, merchant: r.merchantBadge, textHash: c.textHash }));
    expect(v.claims[0].source).toEqual(["accountCredential"]);

    const checker = world.presentationChecker(world.createAccount("business").address);
    const ok = await checkApproval(c, expectedOf(r), world.verifier(), checker);
    expect(ok.issues).toEqual([]);
    expect(ok.auditAnchorTx).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses: no checker, another order, another amount, someone else's wallet, a tampered proof, an identity credential", async () => {
    const world = new MockWorld();
    const ada = world.createAccount("human", { dob: "1990-01-01" });
    const eve = world.createAccount("human", { dob: "1990-01-01" });
    const checker = world.presentationChecker();
    const r = order(world, ada.address);
    const consent = (who: string) => new WalletConsent(world.proofRequester(who), world.wallet(who), { issuers: [MOCK_IDP.human] });
    const c = await consent(ada.address).request(r);

    expect((await checkApproval(c, expectedOf(r), world.verifier())).issues).toEqual(["approval_unverifiable"]); // fail closed
    expect((await checkApproval(c, { ...expectedOf(r), orderHash: "b".repeat(64) }, world.verifier(), checker)).issues).toEqual(["approval_context_mismatch"]);
    expect((await checkApproval(c, { ...expectedOf(r), amount: USDR(450).toString() }, world.verifier(), checker)).issues).toEqual(["approval_context_mismatch"]);

    // Eve approves an order for Ada's agent: a valid proof, but not by the mandate owner.
    const byEve = await consent(eve.address).request({ ...r, owner: ada.address });
    expect((await checkApproval(byEve, expectedOf(r), world.verifier(), checker)).issues).toEqual(["approval_not_by_owner"]);

    // Tampered: a different text hash under the same proof, or an edited presentation.
    expect((await checkApproval({ ...c, textHash: sha256Hex("something else") }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["approval_context_mismatch"]);
    const p = structuredClone(c.wallet!.presentation) as { credentials: { account: string }[] };
    p.credentials[0].account = eve.address;
    expect((await checkApproval({ ...c, wallet: { request: c.wallet!.request, presentation: p } }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["approval_proof_invalid"]);

    // An identity credential cannot be tied to an account: refused before any chain lookup.
    const req = structuredClone(c.wallet!.request) as { subjectClaims: { source: string[] }[] };
    req.subjectClaims[0].source = ["identityCredential", "accountCredential"];
    expect((await checkWalletApproval({ request: req, presentation: c.wallet!.presentation }, { ...expectedOf(r), textHash: c.textHash }, checker)).issues).toEqual(["approval_not_account_bound"]);
  });

  it("a request that was never anchored on chain is refused", async () => {
    const world = new MockWorld();
    const ada = world.createAccount("human", { dob: "1990-01-01" });
    const r = order(world, ada.address);
    const c = (await new WalletConsent(world.proofRequester(ada.address), world.wallet(ada.address), { issuers: [MOCK_IDP.human] }).request(r)) as ConsentResult;
    world.dataRegistrations.length = 0;
    expect((await checkApproval(c, expectedOf(r), world.verifier(), world.presentationChecker())).issues).toEqual(["approval_proof_invalid"]);
  });
});

describe("full flow with wallet proofs (the live design, offline)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("Ada approves champagne in her wallet; FreshMart checks it against the chain and logs the audit anchor", async () => {
    s = await buildMockScenario({ walletProofs: true });
    const o = await s.kit.purchase(s.shopUrl, CHAMPAGNE);
    expect(o.status).toBe("paid");
    expect(o.status === "paid" && o.consent?.method).toBe("concordium-wallet");
    const v = s.merchantLedger.all.find((e) => e.type === "payment_verified")!;
    expect(v.data.consent).toMatchObject({ method: "concordium-wallet" });
    expect((v.data.consent as { auditAnchorTx: string }).auditAnchorTx).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Ada declines in her wallet: no payment", async () => {
    s = await buildMockScenario({ walletProofs: true });
    (s.kit as any).cfg.consent = new WalletConsent(s.world.proofRequester(s.kitAccount.address), s.world.wallet(s.ada.address, false), { issuers: [MOCK_IDP.human] });
    const o = await s.kit.purchase(s.shopUrl, CHAMPAGNE);
    expect(o.status === "denied" && o.reasons[0]).toBe("owner_declined");
  });

  it("Verify & Pay: wine is paid only with Ada's age proof for this order; the subject is the mandate owner", async () => {
    s = await buildMockScenario({ walletProofs: true });
    const o = await s.kit.purchase(s.shopUrl, WINE);
    expect(o.status).toBe("paid");
    expect(s.adaWallet.shown.at(-1)?.title).toBe("Prove you are 18+");
    const v = s.merchantLedger.all.find((e) => e.type === "payment_verified")!;
    expect(v.data.age).toMatchObject({ subject: s.ada.address });
  });

  it("an under-18 owner's wallet cannot produce the proof: no payment", async () => {
    s = await buildMockScenario({ walletProofs: true });
    const o = await s.teenAgent.purchase(s.shopUrl, WINE);
    expect(o.status === "denied" && o.reasons).toEqual(["age_proof_not_given"]);
  });

  it("an age proof made for another order is refused by the merchant", async () => {
    s = await buildMockScenario({ walletProofs: true });
    // Prove once for a first wine order, then replay that proof for a second order.
    let saved: unknown;
    const real = (s.kit as any).cfg.attributes;
    (s.kit as any).cfg.attributes = {
      prove: async (...a: unknown[]) => (saved ??= await real.prove(...a)),
    };
    expect((await s.kit.purchase(s.shopUrl, WINE)).status).toBe("paid");
    const o = await s.kit.purchase(s.shopUrl, WINE);
    expect(o.status === "denied" && o.reasons).toEqual(expect.arrayContaining(["age_proof_invalid", "age_over_18_not_proven"]));
  });

  it("the buyer refuses to forward an age request that asks for more than the age (data minimisation)", () => {
    const world = new MockWorld();
    const make = (spec: ReturnType<typeof ageSpec>) => world.proofRequester("x").create(spec);
    const h = "c".repeat(64);
    return Promise.all([
      make(ageSpec(18, h, [0])).then((r) => expect(checkAgeRequest(r, h, 18)).toEqual([])),
      make({ ...ageSpec(18, h, [0]), statements: [{ type: "age_over", years: 18 }, { type: "reveal", attribute: "nationality" }] }).then((r) => expect(checkAgeRequest(r, h, 18)).toContain("age_request_overreach")),
      make(ageSpec(21, h, [0])).then((r) => expect(checkAgeRequest(r, h, 18)).toContain("age_request_overreach")),
      make(ageSpec(18, "d".repeat(64), [0])).then((r) => expect(checkAgeRequest(r, h, 18)).toContain("age_request_not_bound_to_order")),
    ]);
  });
});

describe("merchant company proof (legal name from a business identity provider)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("Kit records FreshMart's proven legal name and country", async () => {
    s = await buildMockScenario({ walletProofs: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    const c = s.kitLedger.all.find((e) => e.type === "counterparty_check")!;
    expect(c.data).toMatchObject({ business: true, company: { ok: true, legalName: "FreshMart Groceries Ltd", legalCountry: "NG", issuer: MOCK_IDP.business } });
  });

  it("refuses a proof for another badge, from another account, or from a non-business IdP", async () => {
    s = await buildMockScenario({ walletProofs: true });
    const checker = s.world.presentationChecker();
    const exp = { badge: s.shopBadge, accounts: [s.shop.address], businessIssuers: [MOCK_IDP.business] };
    expect((await checkCompanyProof(s.companyProof, exp, checker)).ok).toBe(true);
    expect((await checkCompanyProof(s.companyProof, { ...exp, badge: s.fakeBadge }, checker)).issues).toEqual(["company_proof_other_badge"]);
    expect((await checkCompanyProof(s.companyProof, { ...exp, accounts: [s.fake.address] }, checker)).issues).toEqual(["company_proof_not_by_merchant"]);
    expect((await checkCompanyProof(undefined, exp, checker)).issues).toEqual(["company_proof_missing"]);

    // A person (IdP 0) can hold a legalName-like attribute; only a business IdP counts.
    const person = s.world.createAccount("human", { attributes: { legalName: "FreshMart Groceries Ltd", legalCountry: "NG" } });
    const request = await s.world.proofRequester(person.address).create(companySpec(s.shopBadge, "freshmart.example", [MOCK_IDP.human]));
    const p = { v: 1 as const, badge: s.shopBadge, request, presentation: await s.world.wallet(person.address).present(request, { title: "", text: "" }) };
    expect((await checkCompanyProof(p, { ...exp, accounts: [person.address] }, checker)).issues).toEqual(["company_proof_issuer_not_business"]);
  });

  it("with requireCompanyProof, a business-IdP merchant without a company proof is not treated as a business", async () => {
    s = await buildMockScenario({ walletProofs: true });
    (s.kit as any).f = (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("/.well-known/signet-company") ? Promise.resolve(new Response("{}", { status: 404 })) : fetch(input, init));
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("denied");
    const c = s.kitLedger.all.find((e) => e.type === "counterparty_check")!;
    expect(c.data).toMatchObject({ business: false, company: { ok: false, issues: ["company_proof_missing"] } });
  });
});
