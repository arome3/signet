import { afterEach, describe, expect, it } from "vitest";
import { generateHolderKey } from "../src/core/credential.js";
import { controllersFromTxt, controllerTxt, didJwk, signOffer, signReceiptArtifact, verifyArtifact, type OfferPayload } from "../src/core/offerreceipt.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

const key = generateHolderKey();
const offer: OfferPayload = { version: 1, resourceUrl: "https://freshmart.example/orders/o1/pay", scheme: "exact", network: "ccd:test", asset: "USDR", payTo: "shopAcct", amount: "2500000", validUntil: 2_000_000_000 };

describe("x402 offer-and-receipt (JWS, EdDSA, DNS-authorised signer)", () => {
  it("verifies an offer signed by the key the domain's _controllers TXT names", () => {
    const dids = controllersFromTxt([controllerTxt(key.publicKey), "unrelated"]);
    expect(dids).toEqual([didJwk(key.publicKey)]);
    const v = verifyArtifact<OfferPayload>(signOffer(offer, key.privateKey, key.publicKey), dids, { amount: "2500000", payTo: "shopAcct" });
    expect(v.issues).toEqual([]);
    expect(v.payload?.resourceUrl).toBe(offer.resourceUrl);
  });

  it("refuses an unauthorised key, changed terms, and a missing or forged artifact", () => {
    const other = generateHolderKey();
    const dids = [didJwk(key.publicKey)];
    expect(verifyArtifact(signOffer(offer, other.privateKey, other.publicKey), dids, {}).issues).toEqual(["signer_not_authorized_for_domain"]);
    expect(verifyArtifact(signOffer(offer, key.privateKey, key.publicKey), dids, { amount: "9900000" }).issues).toEqual(["signed_artifact_mismatch:amount"]);
    expect(verifyArtifact(undefined, dids, {}).issues).toEqual(["signed_artifact_missing"]);
    const a = signOffer(offer, key.privateKey, key.publicKey);
    const [h, , sig] = a.signature.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...offer, amount: "1" })).toString("base64url")}.${sig}`;
    expect(verifyArtifact({ ...a, signature: forged }, dids, {}).issues).toEqual(["signed_artifact_invalid"]);
    expect(verifyArtifact(signReceiptArtifact({ version: 1, network: "ccd:test", resourceUrl: offer.resourceUrl, payer: "kit", issuedAt: 1 }, key.privateKey, key.publicKey), dids, { payer: "kit" }).issues).toEqual([]);
  });
});

describe("signed offers end to end (mock chain)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("pays against a signed offer and keeps a signed x402 receipt", async () => {
    s = await buildMockScenario({ signedOffers: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    const delivery = s.kitLedger.all.filter((e) => e.type === "delivery").at(-1)!;
    expect(delivery.data).toMatchObject({ receiptOk: true, receiptIssues: [] });
  });

  it("refuses when the domain stops authorising the signing key", async () => {
    s = await buildMockScenario({ signedOffers: true });
    s.world.dnsTxt.set("_controllers.freshmart.example", [controllerTxt(generateHolderKey().publicKey)]);
    const r = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(r.status).toBe("denied");
    expect((r as { reasons: string[] }).reasons).toContain("offer_signer_not_authorized_for_domain");
  });
});
