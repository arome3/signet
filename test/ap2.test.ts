import { describe, expect, it } from "vitest";
import { ap2Currency, closePayment, exportAp2, issuerDid, toMinor, verifyAp2Payment, VCT } from "../src/core/ap2.js";
import { generateHolderKey } from "../src/core/credential.js";
import { parseMandate } from "../src/core/mandate.js";
import { fromB64u, sha256b64u, splitCompact, verifyJws } from "../src/core/sdjwt.js";

const issuer = generateHolderKey();
const holder = generateHolderKey();
const now = new Date("2026-11-16T12:00:00Z");
const mandate = parseMandate({
  version: 1,
  agent: "AgentBadge1",
  owner: "OwnerAcct1",
  asset: "EUDemo",
  perPaymentLimit: "20000000",
  dailyLimit: "50000000",
  hardLimit: "200000000",
  validUntil: "2026-12-31T00:00:00Z",
  credential: { registry: "12900,0", holderKey: holder.publicKey },
});
const freshmart = { id: "JyP9WsMGk7XNjLG1b5fNv", name: "FreshMart", website: "https://freshmart.arnen.ai" };
const quickmart = { id: "QuickBadge1", name: "QuickMart", website: "https://quickmart.example" };
const exported = () => exportAp2(mandate, { network: "testnet", issuerSeed: issuer.privateKey, payees: [freshmart, quickmart], now });
const close = (open: string, over: Partial<Parameters<typeof closePayment>[1]> = {}) =>
  closePayment(open, { holderSeed: holder.privateKey, payee: freshmart, amountMinor: 430, currency: "EUR", transactionId: sha256b64u("offer-1"), instrument: { id: "ccd-plt:EUDemo", type: "concordium_plt" }, aud: freshmart.id, nonce: "n-1", now, ...over });
const verify = (chain: string, over: Partial<Parameters<typeof verifyAp2Payment>[1]> = {}) => verifyAp2Payment(chain, { issuerKeyHex: issuer.publicKey, aud: freshmart.id, nonce: "n-1", spentMinor: 0, now, ...over });

describe("AP2 v0.2 export of a Signet mandate", () => {
  it("issues today's open payment mandate: per-payment range, daily budget, payees, cnf = holder key", () => {
    const e = exported();
    const { jws, disclosures } = splitCompact(e.payment);
    const issuerClaims = verifyJws(jws, issuer.publicKey).payload;
    expect(issuerClaims.iss).toBe(issuerDid("testnet", "12900,0"));
    expect(issuerClaims.iss).toBe("did:ccd:testnet:sci:12900:0/issuer");
    expect(issuerClaims.exp).toBe(Date.parse("2026-11-17T00:00:00Z") / 1000);
    const open = disclosures[0].value as Record<string, any>;
    expect(open.vct).toBe(VCT.paymentOpen);
    expect(open.constraints).toEqual(
      expect.arrayContaining([
        { type: "payment.amount_range", currency: "EUR", max: 2000, min: 0 },
        { type: "payment.budget", currency: "EUR", max: 5000 },
        { type: "payment.reference", conditional_transaction_id: sha256b64u(e.checkout) },
      ]),
    );
    expect(Buffer.from(fromB64u(open.cnf.jwk.x)).toString("hex")).toBe(holder.publicKey);
    // Payees are digests in the claim, values only in disclosures.
    expect(JSON.stringify(open)).not.toContain("FreshMart");
  });

  it("maps assets and amounts conservatively", () => {
    expect(ap2Currency("EUDemo")).toEqual({ currency: "EUR", minorDigits: 2 });
    expect(ap2Currency("USDR").currency).toBe("USD");
    expect(() => ap2Currency("CCD")).toThrow();
    expect(toMinor(4_309_999n, 6, 2)).toBe(430);
    expect(() => exportAp2(parseMandate({ ...mandate, credential: undefined }), { network: "testnet", issuerSeed: issuer.privateKey, payees: [] })).toThrow(/credential/);
  });
});

describe("AP2 closed payment mandate and verifier", () => {
  it("verifies a payment inside the mandate, disclosing only the payee being paid", () => {
    const e = exported();
    const chain = close(e.payment);
    const presented = chain.slice(0, chain.indexOf("~~") + 1);
    expect(splitCompact(presented).disclosures.map((d) => (d.value as Record<string, string>).vct ?? (d.value as Record<string, string>).name)).toEqual([VCT.paymentOpen, "FreshMart"]);
    const v = verify(chain, { checkoutHash: sha256b64u(e.checkout) });
    expect(v).toMatchObject({ ok: true, errors: [], payee: freshmart, amount: { amount: 430, currency: "EUR" } });
    expect(v.reference).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verify(chain, { checkoutHash: sha256b64u(exported().checkout) }).errors).toEqual(["unresolved_constraint:payment.reference"]);
  });

  it("enforces the budget with the spend computed from chain (AP2 leaves this total open)", () => {
    const chain = close(exported().payment, { amountMinor: 1500 });
    expect(verify(chain, { spentMinor: 3400 }).ok).toBe(true);
    expect(verify(chain, { spentMinor: 3600 }).errors).toEqual(["unresolved_constraint:payment.budget"]);
  });

  it("refuses over-range amounts, unlisted payees and wrong currency", () => {
    const open = exported().payment;
    expect(verify(close(open, { amountMinor: 2001 })).errors).toEqual(["unresolved_constraint:payment.amount_range"]);
    expect(verify(close(open, { currency: "USD" })).errors).toContain("unresolved_constraint:payment.amount_range");
    expect(() => close(open, { payee: { id: "Attacker", name: "x", website: "https://x" } })).toThrow(/not in the open mandate/);
  });

  it("refuses a chain signed by another agent key, for another audience or nonce, or by another issuer", () => {
    const open = exported().payment;
    expect(verify(close(open, { holderSeed: generateHolderKey().privateKey })).errors.join()).toMatch(/bad signature/);
    expect(verify(close(open, { aud: "OtherShop" })).errors).toContain("invalid_mandate:aud");
    expect(verify(close(open, { nonce: "replayed" })).errors).toContain("invalid_mandate:nonce");
    expect(verify(close(open), { issuerKeyHex: generateHolderKey().publicKey }).errors.join()).toMatch(/bad signature/);
  });

  it("binds the exact transaction, and never matches payees on empty ids (arXiv 2609.00060: P1, AP2-17)", () => {
    const open = exported().payment;
    const tx = sha256b64u("offer-1");
    expect(verify(close(open), { transactionId: tx }).ok).toBe(true);
    expect(verify(close(open), { transactionId: sha256b64u("offer-2") }).errors).toEqual(["invalid_mandate:transaction_id"]);
    // An issuer that listed a payee without an id: a closed mandate for it is refused, not matched on "".
    const blank = { id: "", name: "FreshMart", website: "https://freshmart.arnen.ai" };
    const e = exportAp2(mandate, { network: "testnet", issuerSeed: issuer.privateKey, payees: [blank], now });
    const errors = verify(close(e.payment, { payee: blank })).errors;
    expect(errors).toContain("invalid_mandate:payee_id");
    expect(errors).toContain("unresolved_constraint:payment.allowed_payees");
  });

  it("refuses tampering: sd_hash breaks if the presented open mandate changes", () => {
    const chain = close(exported().payment);
    const other = close(exported().payment);
    const join = chain.indexOf("~~");
    const mixed = other.slice(0, other.indexOf("~~")) + chain.slice(join);
    expect(verify(mixed).errors).toContain("invalid_mandate:sd_hash");
  });

  it("refuses expired mandates and unknown constraints", () => {
    const chain = close(exported().payment);
    expect(verify(chain, { now: new Date("2026-11-18T00:00:00Z") }).errors).toContain("invalid_credential:expired");
    expect(verifyAp2Payment("garbage", { issuerKeyHex: issuer.publicKey, aud: "x", spentMinor: 0 }).ok).toBe(false);
  });
});

describe("A2A signet-mandate/v1 extension", () => {
  it("sits beside the badge extension, names the mandate hash and credential, and replaces an older copy", async () => {
    const { signetMandateExtension, withSignetExtension, SIGNET_MANDATE_EXTENSION } = await import("../src/core/a2a.js");
    const { mandateHash } = await import("../src/core/mandate.js");
    const badge = { uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", required: false, params: {} };
    const card = { name: "Kit", capabilities: { streaming: false, extensions: [badge] } };
    const ext = signetMandateExtension(mandate, { chain: "4221332d34e1694168c2a0c0b3fd0f27", mandateUrl: "https://example.test/m.json" });
    const once = withSignetExtension(card, ext);
    const twice = withSignetExtension(once, ext);
    expect(twice.capabilities.extensions).toHaveLength(2);
    expect(twice.capabilities.extensions[0]).toEqual(badge);
    expect(twice.capabilities.extensions[1]).toMatchObject({ uri: SIGNET_MANDATE_EXTENSION, required: false, params: { mandate: { hash: mandateHash(mandate) }, credential: { holderKey: holder.publicKey, registry: "ccd:4221332d34e1694168c2a0c0b3fd0f27:12900.0" } } });
    expect(twice.capabilities.streaming).toBe(false);
  });
});
