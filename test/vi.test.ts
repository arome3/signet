import { describe, expect, it } from "vitest";
import { generateHolderKey } from "../src/core/credential.js";
import { mandateHash, parseMandate } from "../src/core/mandate.js";
import { compact, discloseElement, fromB64u, sha256b64u, splitCompact } from "../src/core/sdjwt.js";
import { checkoutJwt, closeVi, es256Sign, exportVi, newViKey, verifyVi, viPublic, VI_TYP, VI_VCT } from "../src/core/vi.js";

/** Verifiable Intent (draft v0.1): a Signet mandate exported as L1 + L2, closed per payment as L3a + L3b. */
const now = new Date("2026-11-18T12:00:00Z");
const mandate = parseMandate({
  version: 1,
  agent: "AgentBadge1",
  owner: "OwnerAcct1",
  asset: "EUDemo",
  perPaymentLimit: "20000000",
  dailyLimit: "50000000",
  hardLimit: "200000000",
  validUntil: "2026-12-31T00:00:00Z",
  credential: { registry: "13059,0", holderKey: generateHolderKey().publicKey },
});
const freshmart = { id: "JyP9WsMGk7XNjLG1b5fNv", name: "FreshMart", website: "https://freshmart.arnen.ai" };
const clone = { id: "CloneBadge1", name: "FreshMart", website: "https://freshmart-deals.example" };
const keys = { issuerKey: newViKey("issuer-1"), userKey: newViKey("owner-1"), agentKey: newViKey("agent-1") };
const e = exportVi(mandate, { network: "testnet", ...keys, payees: [freshmart], now });
const offer = (merchant = freshmart) => checkoutJwt({ merchant, orderHash: "ab".repeat(32), total: "4300000", asset: "EUDemo", signature: { sig: "merchant" } });
const pay = (o: Partial<Parameters<typeof closeVi>[1]> = {}, l2 = e.l2) =>
  closeVi(l2, { agentKey: keys.agentKey, checkoutJwt: offer(), payee: freshmart, amountMinor: 430, currency: "EUR", instrument: { type: "concordium.plt", id: "EUDemo" }, network: "ccd:testnet", merchantUri: "https://freshmart.arnen.ai", now, ...o });
const verify = (p = pay(), o: Partial<Parameters<typeof verifyVi>[1]> = {}, l2 = e.l2, l1 = e.l1) =>
  verifyVi({ l1, l2, ...p }, { issuerKey: viPublic(keys.issuerKey), networkAud: "ccd:testnet", merchantAud: "https://freshmart.arnen.ai", agent: "AgentBadge1", spentMinor: 0, now, ...o });
const claims = (jws: string) => JSON.parse(fromB64u(jws.split(".")[1]).toString("utf8"));
const header = (jws: string) => JSON.parse(fromB64u(jws.split(".")[0]).toString("utf8"));

describe("Verifiable Intent export of a Signet mandate", () => {
  it("L1 names the owner's Concordium account and the mandate; L2 delegates to the agent's key with the mapped limits", () => {
    const l1 = splitCompact(e.l1).jws;
    expect(header(l1)).toMatchObject({ alg: "ES256", typ: VI_TYP.l1, kid: "issuer-1" });
    expect(claims(l1)).toMatchObject({ iss: "did:ccd:testnet:sci:13059:0/issuer", sub: "OwnerAcct1", vct: VI_VCT.l1, concordium: { mandate: mandateHash(mandate) }, cnf: { jwk: viPublic(keys.userKey) } });
    const { jws, disclosures } = splitCompact(e.l2);
    expect(header(jws)).toMatchObject({ alg: "ES256", typ: VI_TYP.l2 });
    expect(claims(jws)).toMatchObject({ aud: "AgentBadge1", sd_hash: sha256b64u(e.l1), exp: claims(jws).iat + 86400 });
    const [checkout, payment] = disclosures.map((d) => d.value as Record<string, any>);
    expect(checkout).toMatchObject({ vct: "mandate.checkout.open.1", cnf: { jwk: viPublic(keys.agentKey) } });
    expect(payment.constraints).toEqual(
      expect.arrayContaining([
        { type: "mandate.payment.amount_range", currency: "EUR", min: 0, max: 2000 },
        { type: "mandate.payment.budget", currency: "EUR", max: 5000 },
        { type: "mandate.payment.reference", conditional_transaction_id: sha256b64u(disclosures[0].encoded) },
      ]),
    );
    expect(payment.constraints.every((c: { type: string }) => c.type.startsWith("mandate.payment."))).toBe(true);
  });

  it("a payment inside the mandate passes every VI verifier rule", () => {
    const v = verify();
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.amount).toEqual({ currency: "EUR", amount: 430 });
    const l3a = pay().l3a.split("~")[0];
    expect(header(l3a)).toEqual({ typ: "kb-sd-jwt", kid: "agent-1", alg: "ES256" });
    expect(claims(l3a).cnf).toBeUndefined();
  });

  it("refuses what the mandate does not allow, and reports every violation", () => {
    expect(verify(pay({ amountMinor: 2001 })).errors).toContain("amount_out_of_range");
    expect(verify(pay(), { spentMinor: 4800 }).errors).toContain("budget_exceeded");
    expect(verify(pay({ payee: clone, checkoutJwt: offer(clone) })).errors).toEqual(expect.arrayContaining(["merchant_not_allowed", "payee_not_allowed"]));
    expect(verify(pay({ currency: "USD" })).errors).toEqual(expect.arrayContaining(["amount_currency", "budget_currency"]));
  });

  it("refuses broken delegation: wrong keys, swapped layers, a stale L3, the wrong audience", () => {
    const stranger = newViKey("agent-1");
    expect(verify(pay({ agentKey: stranger })).ok).toBe(false);
    expect(verify(pay(), { issuerKey: viPublic(newViKey("issuer-1")) }).ok).toBe(false);
    const other = exportVi(mandate, { network: "testnet", ...keys, payees: [freshmart], now });
    expect(verify(pay(), {}, e.l2, other.l1).errors).toContain("l2_sd_hash");
    expect(verify(pay(), { now: new Date(now.getTime() + 3600_000) }).errors).toEqual(expect.arrayContaining(["l3a_expired", "l3b_expired"]));
    expect(verify(pay(), { merchantAud: "https://elsewhere.example" }).errors).toContain("l3b_aud");
    const p = pay();
    expect(verify({ l3a: p.l3a, l3b: pay({ checkoutJwt: offer().replace(/.$/, (c) => (c === "A" ? "B" : "A")) }).l3b }).errors).toContain("transaction_id_not_checkout");
  });

  it("a constraint type VI does not register is a violation in an open mandate (so Signet exports none)", () => {
    const { jws, disclosures } = splitCompact(e.l2);
    expect(disclosures.flatMap((d) => (d.value as { constraints: { type: string }[] }).constraints.map((c) => c.type)).every((t) => t.startsWith("mandate."))).toBe(true);
    // The owner signs an L2 whose payment mandate adds Signet's daily-category rule as a custom type.
    const [co, po] = disclosures;
    const custom = discloseElement({ ...(po.value as object), constraints: [...(po.value as { constraints: unknown[] }).constraints, { type: "network.signet.categories", allowed: ["groceries"] }] });
    const body = claims(jws);
    const l2 = compact(es256Sign({ typ: VI_TYP.l2, kid: "owner-1" }, { ...body, delegate_payload: [{ "...": co.digest }, { "...": custom.digest }] }, keys.userKey), [co, custom]);
    expect(verify(pay({}, l2), {}, l2).errors).toContain("unknown_constraint:network.signet.categories");
  });
});
