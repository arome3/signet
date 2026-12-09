import { afterEach, describe, expect, it } from "vitest";
import { checkApproval, strongCase, WalletConsent } from "../src/core/consent.js";
import { orderResource, personContext, readRequest } from "../src/core/proofs.js";
import type { ConsentRequest } from "../src/core/types.js";
import { MOCK_IDP, MockWorld } from "../src/mock/world.js";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";

function order(owner: string, reasons: string[]): ConsentRequest {
  return { orderId: "ord_1", orderHash: "a".repeat(64), agent: "MockKit", owner, merchantBadge: "MockShop", merchantName: "FreshMart", amount: USDR(45), asset: "USDR", summary: "1x Champagne", reasons };
}
const expectedOf = (r: ConsentRequest) => ({ owner: r.owner, agent: r.agent, orderHash: r.orderHash, merchant: r.merchantBadge, amount: r.amount.toString(), asset: r.asset });

function setup(answer: boolean | ((req: unknown, d: { title: string }) => boolean) = true) {
  const world = new MockWorld();
  const ada = world.createAccount("human", { dob: "1990-01-01" });
  const wallet = world.wallet(ada.address, answer);
  const checker = world.presentationChecker();
  const consent = new WalletConsent(world.proofRequester(ada.address), wallet, { issuers: [MOCK_IDP.human], strong: { checker } });
  return { world, ada, wallet, checker, consent };
}

describe("strong cases", () => {
  it("over the day's limit, an ask-me category or a split purchase; not the per-payment limit alone, not refunds", () => {
    expect(strongCase({ reasons: ["daily_limit_exceeded"] })).toBe(true);
    expect(strongCase({ reasons: ["category_needs_consent:alcohol"] })).toBe(true);
    expect(strongCase({ reasons: ["split_purchase_suspected"] })).toBe(true);
    expect(strongCase({ reasons: ["per_payment_limit_exceeded"] })).toBe(false);
    expect(strongCase({ reasons: ["category_not_preapproved:toys"] })).toBe(false);
    expect(strongCase({ reasons: ["delivery_shortfall", "daily_limit_exceeded"] })).toBe(false);
  });
});

describe("strong approval: owner's wallet, then a verified person in the ID app", () => {
  it("asks twice for a strong case, binds the person proof to the same approval, and the merchant accepts both", async () => {
    const { wallet, checker, consent, world, ada } = setup();
    const r = order(ada.address, ["per_payment_limit_exceeded", "daily_limit_exceeded"]);
    const c = await consent.request(r);
    expect(c.approved).toBe(true);
    expect(wallet.shown.map((d) => d.title)).toEqual(["Approve a payment by your agent", "Confirm in the Concordium ID app"]);
    const v = readRequest(c.person!.request)!;
    expect(v.claims[0].source).toEqual(["identityCredential"]);
    expect(v.resourceId).toBe(orderResource(r.orderHash));
    expect(v.contextString).toBe(personContext({ ...r, merchant: r.merchantBadge, textHash: c.textHash }));
    expect(c.personRequestAnchorTx).toBe(v.anchorTx);
    expect((await checkApproval(c, expectedOf(r), world.verifier(), checker)).issues).toEqual([]);
  });

  it("asks once when the case is not strong", async () => {
    const { wallet, consent, ada } = setup();
    const c = await consent.request(order(ada.address, ["per_payment_limit_exceeded"]));
    expect(c.approved).toBe(true);
    expect(c.person).toBeUndefined();
    expect(wallet.shown).toHaveLength(1);
  });

  it("no payment when the person step is declined; its anchor is still reported (the agent counts it)", async () => {
    const { consent, ada } = setup((_req, d) => d.title !== "Confirm in the Concordium ID app");
    const c = await consent.request(order(ada.address, ["daily_limit_exceeded"]));
    expect(c.approved).toBe(false);
    expect(c.personRequestAnchorTx).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the merchant refuses a person proof for another approval, a swapped proof, or with no checker", async () => {
    const { checker, consent, world, ada } = setup();
    const r = order(ada.address, ["daily_limit_exceeded"]);
    const c = await consent.request(r);
    const other = await consent.request({ ...r, orderHash: "b".repeat(64) });
    // The person proof of another order rides along with this order's owner approval.
    expect((await checkApproval({ ...c, person: other.person }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["person_context_mismatch"]);
    // This order's person request with another order's presentation.
    expect((await checkApproval({ ...c, person: { request: c.person!.request, presentation: other.person!.presentation } }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["person_proof_invalid"]);
    // The owner's account proof cannot pose as the person step (different context).
    expect((await checkApproval({ ...c, person: c.wallet }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["person_context_mismatch"]);
    // A garbage person field is not ignored.
    expect((await checkApproval({ ...c, person: null as never }, expectedOf(r), world.verifier(), checker)).issues).toEqual(["person_unverifiable"]);
  });
});

describe("full flow (offline)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("champagne after the weekly shop goes over the day's limit: both steps, paid, recorded by both sides", async () => {
    s = await buildMockScenario({ walletProofs: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 2 }, { sku: "eggs", qty: 1 }])).status).toBe("paid");
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }]);
    expect(o.status).toBe("paid");
    expect(s.adaWallet.shown.map((d) => d.title)).toContain("Confirm in the Concordium ID app");
    const kit = s.kitLedger.all.filter((e) => e.type === "consent_result").at(-1)!;
    expect(kit.data).toMatchObject({ approved: true, verifiedPerson: true });
    expect(kit.data.personRequestAnchorTx).toMatch(/^[0-9a-f]{64}$/);
    const v = s.merchantLedger.all.filter((e) => e.type === "payment_verified").at(-1)!;
    expect(v.data.consent).toMatchObject({ method: "concordium-wallet", verifiedPerson: true });
    const { ownerSnapshot } = await import("../src/owner/snapshot.js");
    const snap = ownerSnapshot(s.kitLedger.all, s.signedMandate);
    expect(snap.orders.find((x) => o.status === "paid" && x.orderId === o.receipt.orderId)?.approval).toMatchObject({ approved: true, verifiedPerson: true });
    // A later payment still passes the spend proof, which now counts the person request anchor too.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
  });
});

describe("spend proof", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("the agent counts both request anchors of a strong approval when its own account sent them", async () => {
    s = await buildMockScenario({ walletProofs: true });
    const account = s.kitAccount.address;
    const [owner, person] = ["1".repeat(64), "2".repeat(64)];
    s.kitLedger.append({ type: "consent_result", actor: s.kitBadge, orderId: "ord_x", data: { approved: false, method: "concordium-wallet", requestAnchorTx: owner, personRequestAnchorTx: person } });
    (s.kit as any).cfg.spendReader = { nextNonce: async () => 0n, accountTx: async () => ({ sender: account, blockHeight: 10n }) };
    const proof = await (s.kit as any).spendProof({ nonce: "0", height: "0" });
    expect(proof.txs).toEqual(expect.arrayContaining([owner, person]));
  });
});
