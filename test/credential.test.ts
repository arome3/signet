import { afterEach, describe, expect, it } from "vitest";
import { SignetBuyer } from "../src/buyer/agent.js";
import { AutoConsent } from "../src/core/consent.js";
import {
  checkHolderProof,
  checkMandateCredential,
  CIS4_TEMPLATE_MODULE,
  credentialMetadataHash,
  generateHolderKey,
  holderPublicKey,
  proveHolder,
  type CredentialRegistryReader,
} from "../src/core/credential.js";
import { AuditLedger } from "../src/core/ledger.js";
import { parseMandate } from "../src/core/mandate.js";
import { MockWorld } from "../src/mock/world.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

function setup(opts: { owner?: string } = {}) {
  const world = new MockWorld();
  const owner = world.createAccount("human").address;
  const registry = world.initCredentialRegistry(opts.owner ?? owner);
  const holder = generateHolderKey();
  const mandate = parseMandate({
    version: 1,
    agent: "AgentBadge1",
    owner,
    asset: "USDR",
    perPaymentLimit: "1",
    dailyLimit: "2",
    hardLimit: "3",
    validUntil: "2099-01-01T00:00:00Z",
    credential: { registry, holderKey: holder.publicKey },
  });
  const register = (over: Partial<Parameters<MockWorld["registerCredential"]>[2]> = {}) =>
    world.registerCredential(opts.owner ?? owner, registry, {
      holderKey: holder.publicKey,
      holderRevocable: true,
      validFrom: Date.now() - 1000,
      validUntil: Date.parse(mandate.validUntil),
      metadataUrl: "https://example.test/c.json",
      metadataHash: credentialMetadataHash(mandate),
      ...over,
    });
  return { world, owner, registry, holder, mandate, register, reader: world.credentialReader() };
}

describe("mandate credential (CIS-4) checks", () => {
  it("accepts an active credential bound to this mandate", async () => {
    const t = setup();
    t.register();
    expect(await checkMandateCredential(t.mandate, t.reader)).toEqual([]);
  });

  it("refuses revoked, expired and not-yet-active credentials", async () => {
    const t = setup();
    t.register();
    t.world.revokeCredential(t.owner, t.registry, t.holder.publicKey);
    expect(await checkMandateCredential(t.mandate, t.reader)).toEqual(["credential_revoked"]);
    t.world.restoreCredential(t.owner, t.registry, t.holder.publicKey);
    expect(await checkMandateCredential(t.mandate, t.reader)).toEqual([]);

    const e = setup();
    e.register({ validUntil: Date.now() - 1 });
    expect(await checkMandateCredential(e.mandate, e.reader)).toEqual(["credential_expired"]);
    const n = setup();
    n.register({ validFrom: Date.now() + 60_000 });
    expect(await checkMandateCredential(n.mandate, n.reader)).toEqual(["credential_not_active"]);
  });

  it("refuses a registry the owner does not control, or one running another module", async () => {
    const world = new MockWorld();
    const stranger = world.createAccount("human").address;
    const t = setup({ owner: stranger });
    t.register();
    expect(await checkMandateCredential(t.mandate, t.reader)).toContain("credential_registry_not_owners");
    const u = setup();
    u.register();
    expect(await checkMandateCredential(u.mandate, u.reader, { modules: ["00".repeat(32)] })).toContain("credential_registry_untrusted");
    expect(CIS4_TEMPLATE_MODULE).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a credential registered for a different mandate", async () => {
    const t = setup();
    t.register({ metadataHash: "ab".repeat(32) });
    expect(await checkMandateCredential(t.mandate, t.reader)).toEqual(["credential_mandate_mismatch"]);
  });

  it("fails closed when the chain cannot be read", async () => {
    const t = setup();
    t.register();
    const broken: CredentialRegistryReader = { ...t.reader, status: async () => Promise.reject(new Error("ECONNRESET")) };
    expect(await checkMandateCredential(t.mandate, broken)).toEqual(["credential_unverifiable"]);
    expect(await checkMandateCredential(t.mandate, undefined)).toEqual(["credential_unverifiable"]);
    const unregistered = setup();
    expect(await checkMandateCredential(unregistered.mandate, unregistered.reader)).toEqual(["credential_unverifiable"]);
  });

  it("only requires a credential when asked to", async () => {
    const t = setup();
    const { credential: _drop, ...rest } = t.mandate;
    const plain = parseMandate(rest);
    expect(await checkMandateCredential(plain, t.reader)).toEqual([]);
    expect(await checkMandateCredential(plain, t.reader, { require: true })).toEqual(["credential_missing"]);
  });
});

describe("holder proof", () => {
  const ctx = { audience: "ShopBadge", orderHash: "aa".repeat(32), session: "s1", nonce: "n1" };
  it("binds the agent's holder key to one order for one merchant", () => {
    const k = generateHolderKey();
    expect(holderPublicKey(k.privateKey)).toBe(k.publicKey);
    const p = proveHolder(k.privateKey, ctx);
    expect(checkHolderProof(p, k.publicKey, ctx)).toEqual([]);
    expect(checkHolderProof(p, k.publicKey, { ...ctx, orderHash: "bb".repeat(32) })).toEqual(["credential_holder_signature"]);
    expect(checkHolderProof(p, k.publicKey, { ...ctx, audience: "OtherShop" })).toEqual(["credential_holder_signature"]);
    expect(checkHolderProof(p, generateHolderKey().publicKey, ctx)).toEqual(["credential_holder_key_mismatch"]);
    expect(checkHolderProof(undefined, k.publicKey, ctx)).toEqual(["credential_holder_proof_missing"]);
    expect(checkHolderProof({ ...p, signature: "00".repeat(64) }, k.publicKey, ctx)).toEqual(["credential_holder_signature"]);
  });
});

describe("kill switch end to end (mock chain)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  /** Kit with its own credential check disabled (a compromised runtime that ignores Stop). */
  const rogueKit = (sc: Scenario, holderPrivateKey?: string) => {
    const alwaysActive: CredentialRegistryReader = { ...sc.world.credentialReader(), status: async () => "active" };
    return new SignetBuyer({
      badge: sc.kitBadge,
      mandate: sc.signedMandate,
      prover: sc.world.prover(sc.kitAccount.address),
      attributes: sc.world.attributeProver(sc.kitAccount.address),
      rail: sc.world.rail(sc.kitAccount.address),
      registry: sc.world.registry(),
      verifier: sc.world.verifier(),
      consent: new AutoConsent(true, sc.world.prover(sc.ada.address)),
      ledger: new AuditLedger(),
      directory: sc.directoryCfg,
      credential: { reader: alwaysActive, holderPrivateKey },
    });
  };

  it("pays while active; after Stop the agent refuses itself and the merchant refuses a rogue agent", async () => {
    s = await buildMockScenario({ credential: true });
    const ok = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(ok.status).toBe("paid");

    s.stopKit();
    const self = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(self).toMatchObject({ status: "denied", stage: "mandate", reasons: ["credential_revoked"] });

    const rogue = await rogueKit(s, s.credential!.holder.privateKey).purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(rogue.status).toBe("denied");
    expect((rogue as { reasons: string[] }).reasons.join()).toMatch(/credential_revoked/);
    expect(s.merchantLedger.all.some((e) => e.type === "payment_rejected" && JSON.stringify(e.data).includes("credential_revoked"))).toBe(true);

    s.restoreKit();
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }])).status).toBe("paid");
  });

  it("an agent without the holder key cannot use the mandate", async () => {
    s = await buildMockScenario({ credential: true });
    const noKey = await rogueKit(s, undefined).purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(noKey).toMatchObject({ status: "denied", stage: "mandate", reasons: ["credential_holder_key_missing"] });
    const wrongKey = await rogueKit(s, generateHolderKey().privateKey).purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(wrongKey).toMatchObject({ status: "denied", reasons: ["credential_holder_key_mismatch"] });
  });
});
