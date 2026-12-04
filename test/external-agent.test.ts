import { createHash, generateKeyPairSync, sign as osslSign, verify as osslVerify } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AccountAddress } from "@concordium/web-sdk";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import {
  checkExternalProof,
  cis8CanonicalMessage,
  cis8Proof,
  externalAgentId,
  externalKeyIdBytes,
  externalPublicKey,
  externalVerdict,
  parseOwnerOfKey,
  registerExternalKeyParam,
  signExternal,
  type ExternalContext,
  type ExternalKey,
  type ExternalProof,
} from "../src/core/external-agent.js";
import * as secp from "../src/core/secp256k1.js";
import { encodeHeader, proveBadge } from "../src/core/challenge.js";
import { signSpend, utcDay } from "../src/core/mandate.js";
import { H, type MandateHeader, type SignetOffer } from "../src/core/protocol.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const priv = (n: number) => {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(n, 28);
  return b;
};

describe("secp256k1 and EIP-191", () => {
  it("derives the well-known addresses of private keys 1 and 2", () => {
    expect(secp.ethAddress(secp.getPublicKey(priv(1)))).toBe("0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
    expect(secp.ethAddress(secp.getPublicKey(priv(2), false))).toBe("0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF");
  });

  it("agrees with OpenSSL: same public key, and each verifies the other's signatures", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const jwk = privateKey.export({ format: "jwk" });
    const d = Buffer.from(jwk.d!, "base64url");
    const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
    expect(hex(secp.getPublicKey(d, false))).toBe(hex(pub));
    const msg = Buffer.from("signet");
    const digest = createHash("sha256").update(msg).digest();
    const mine = secp.signDigest(digest, d);
    const p1363 = Buffer.from(mine.r.toString(16).padStart(64, "0") + mine.s.toString(16).padStart(64, "0"), "hex");
    expect(osslVerify("sha256", msg, { key: publicKey, dsaEncoding: "ieee-p1363" }, p1363)).toBe(true);
    const theirs = osslSign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" });
    let s = BigInt("0x" + hex(theirs.subarray(32)));
    if (s > secp.N / 2n) s = secp.N - s;
    expect(secp.verifyDigest({ r: BigInt("0x" + hex(theirs.subarray(0, 32))), s }, digest, pub)).toBe(true);
    expect(hex(secp.recoverPublicKey(mine, digest, false)!)).toBe(hex(pub));
  });

  it("personal_sign verifies only for the right message and key, and never with high s", () => {
    const k = secp.randomPrivateKey();
    const pub = secp.getPublicKey(k);
    const sig = secp.personalSign("hello", k);
    expect(sig.length).toBe(65);
    expect([27, 28]).toContain(sig[64]);
    expect(secp.verifyPersonal("hello", sig, pub)).toBe(true);
    expect(secp.verifyPersonal("hello", sig, secp.convertPublicKey(pub, false))).toBe(true);
    expect(secp.verifyPersonal("hellO", sig, pub)).toBe(false);
    expect(secp.verifyPersonal("hello", sig, secp.getPublicKey(secp.randomPrivateKey()))).toBe(false);
    const p = secp.parseSignature65(sig)!;
    const high = Buffer.concat([sig.subarray(0, 32), Buffer.from((secp.N - p.s).toString(16).padStart(64, "0"), "hex"), Buffer.from([sig[64] ^ 1])]);
    expect(secp.verifyPersonal("hello", high, pub)).toBe(false);
  });
});

describe("CIS-8 wire format", () => {
  it("builds the canonical message byte for byte as Concordium's hosted Agent Registry MCP does", () => {
    // build_cis8_canonical_bytes (testnet, 17 Nov 2026) for this account, key and ethereum-personal-sign.
    const fromMcp =
      "4349532d382f76312f63616e6f6e6963616cae36af7073f791a277ca37d3c8d3d6794f94c95f337b0717c9bd9d6e3dcac24c013200000000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f7960c0000006569703135353a38343533320c0000006569703135353a383435333216000000736563703235366b312d756e636f6d707265737365644200000004aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff001122334455667788990016000000657468657265756d2d706572736f6e616c2d7369676e";
    const msg = cis8CanonicalMessage({
      account: AccountAddress.fromBase58("4GUEJchoC3Qs8s9NC9QEkHXTq9Kjgoc4YAcWDajCtdmHuZqUUa").decodedAddress,
      contract: { index: 12801n, subindex: 0n },
      genesisHash: Buffer.from("4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796", "hex"),
      key: { namespace: "eip155:84532", keyType: "secp256k1-uncompressed", publicKey: "04aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff0011223344556677889900" },
    });
    expect(msg.toString("hex")).toBe(fromMcp);
  });

  it("serializes registerExternalKey and parses ownerOfKey responses", () => {
    const key: ExternalKey = { namespace: "eip155:84532", keyType: "secp256k1-compressed", publicKey: hex(secp.getPublicKey(priv(7))) };
    const p = registerExternalKeyParam(key, Buffer.alloc(65, 9), [{ key: "signet.mandate", value: "ab" }]);
    const id = externalKeyIdBytes(key);
    expect(p.subarray(0, id.length).equals(id)).toBe(true);
    expect(p.length).toBe(id.length + 4 + 22 + 4 + 65 + 4 + (4 + 14) + (4 + 2));

    const owner = Buffer.alloc(32, 3);
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const s = (t: string) => Buffer.concat([u32(Buffer.byteLength(t)), Buffer.from(t)]);
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64LE(1794263706079n);
    const resp = Buffer.concat([Buffer.from([1]), owner, id, s("ethereum-personal-sign"), u32(1), s("signet.payer"), s("acct"), Buffer.from([0]), ts]);
    expect(parseOwnerOfKey(resp, (b) => hex(b))).toEqual({ owner: hex(owner), key, proofScheme: "ethereum-personal-sign", metadata: { "signet.payer": "acct" }, status: "Active", lastUpdated: 1794263706079 });
    expect(parseOwnerOfKey(Buffer.from([0]), hex)).toBeUndefined();
    expect(() => parseOwnerOfKey(resp.subarray(0, 40), hex)).toThrow();
  });

  it("mock CIS-8 accepts only a proof made for the sending account", async () => {
    const s = await buildMockScenario();
    try {
      const k = hex(secp.randomPrivateKey());
      const key: ExternalKey = { namespace: "eip155:8453", keyType: "secp256k1-compressed", publicKey: externalPublicKey(k) };
      const mallory = s.world.createAccount("human").address;
      const forAda = cis8Proof(k, s.world.cis8Message(s.ada.address, key));
      expect(() => s.world.registerExternalKey(mallory, key, forAda)).toThrow("InvalidProof");
      s.world.registerExternalKey(s.ada.address, key, forAda);
      expect(() => s.world.registerExternalKey(s.ada.address, key, forAda)).toThrow("AlreadyRegistered");
      expect((await s.world.externalKeyReader().ownerOfKey(key))?.owner).toBe(s.ada.address);
      expect(() => s.world.revokeExternalKey(mallory, key)).toThrow("Unauthorized");
    } finally {
      s.close();
    }
  });
});

describe("external agent identity (unit)", () => {
  const k = hex(secp.randomPrivateKey());
  const key: ExternalKey = { namespace: "eip155:84532", keyType: "secp256k1-compressed", publicKey: externalPublicKey(k) };
  const ctx: ExternalContext = { agent: externalAgentId(key), audience: "MerchantBadge", orderHash: "a".repeat(64), session: "ses_1", nonce: "n1" };

  it("CAIP-10 id from the key; an order signature binds agent, merchant, session, nonce and order", () => {
    expect(externalAgentId(key)).toMatch(/^eip155:84532:0x[0-9a-fA-F]{40}$/);
    const p = signExternal(k, key, ctx);
    expect(checkExternalProof(p, key, ctx)).toEqual([]);
    for (const change of [{ audience: "OtherShop" }, { orderHash: "b".repeat(64) }, { session: "ses_2" }, { nonce: "n2" }, { agent: "eip155:1:0x0000000000000000000000000000000000000001" }])
      expect(checkExternalProof(p, key, { ...ctx, ...change })).toEqual(["external_signature_invalid"]);
    expect(checkExternalProof(undefined, key, ctx)).toEqual(["external_proof_missing"]);
    expect(checkExternalProof({ ...p, key: { ...key, namespace: "eip155:1" } }, key, ctx)).toEqual(["external_key_mismatch"]);
  });

  it("an external verdict fails closed: wrong id, no reader, unreadable chain", async () => {
    expect((await externalVerdict("eip155:84532:0x0000000000000000000000000000000000000001", key, undefined)).issues).toEqual(["external_agent_id_mismatch"]);
    expect((await externalVerdict(externalAgentId(key), key, undefined)).issues).toEqual(["external_key_unverifiable"]);
    const broken = { registry: "12801,0", network: "x", ownerOfKey: async () => Promise.reject(new Error("down")) };
    const v = await externalVerdict(externalAgentId(key), key, broken);
    expect(v.verified).toBe(false);
    expect(v.issues).toEqual(["external_key_unverifiable"]);
  });
});

// ---- Merchant and buyer, offline --------------------------------------------------------------------

let open: Scenario | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});
async function world(opts: Parameters<typeof buildMockScenario>[0] = {}) {
  open = await buildMockScenario({ externalAgent: {}, ...opts });
  return open;
}

/** A buyer runtime that skips SignetBuyer's own checks (compromised agent): talks the wire protocol directly. */
async function rawPurchase(s: Scenario, o: { sign?: (ctx: ExternalContext) => ExternalProof | undefined; between?: () => void } = {}) {
  const b = s.base!;
  const r = await fetch(new URL("/orders", s.shopUrl), {
    method: "POST",
    headers: { "content-type": "application/json", [H.agent]: b.id, [H.nonce]: "n1", [H.externalKey]: encodeHeader(b.key) },
    body: JSON.stringify({ items: [{ sku: "bread", qty: 1 }] }),
  });
  if (r.status !== 402) return { stage: "orders", status: r.status, reasons: ((await r.json()) as { reasons: string[] }).reasons };
  const pr = decodePaymentRequiredHeader(r.headers.get(H.paymentRequired)!);
  const offer = pr.extensions!.signet as SignetOffer;
  const req = pr.accepts[0] as PaymentRequirements;
  o.between?.();
  const ctx: ExternalContext = { agent: b.id, audience: offer.merchant.badge, orderHash: offer.orderHash, session: offer.session, nonce: offer.challenge.nonce };
  const external = o.sign ? o.sign(ctx) : signExternal(b.privateKey, b.key, ctx);
  const spend = await signSpend({ agent: b.id, asset: "USDR", day: utcDay(), spent: b.buyer.spentToday().toString(), orderHash: offer.orderHash }, s.world.prover(b.account));
  const mh: MandateHeader = { mandate: b.signedMandate, spend, ...(external ? { external } : {}) };
  const payment = await s.world.rail(b.account).createPayment(req);
  const res = await fetch(new URL(`/orders/${offer.order.id}/pay`, s.shopUrl), {
    method: "POST",
    headers: {
      [H.paymentSignature]: encodePaymentSignatureHeader(payment),
      [H.proof]: encodeHeader(await proveBadge(b.id, s.world.prover(b.account), offer.challenge)),
      [H.attest]: encodeHeader([]),
      [H.mandate]: encodeHeader(mh),
    },
  });
  const body = (await res.json()) as { reasons?: string[] };
  return { stage: "pay", status: res.status, reasons: body.reasons ?? [] };
}

describe("external (EVM) agent pays under the owner's mandate", () => {
  it("a Base agent with no badge, bound to its owner in CIS-8, pays; the merchant records the key it checked", async () => {
    const s = await world();
    const b = s.base!;
    expect(b.id).toBe(externalAgentId(b.key));
    const o = await b.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("paid");
    if (o.status !== "paid") return;
    expect(o.receipt.buyer).toBe(b.id);
    expect(o.receipt.payer).toBe(b.account);
    const verified = s.merchantLedger.all.find((e) => e.type === "payment_verified" && e.orderId === o.receipt.orderId);
    expect(verified?.data.externalKey).toBe(b.id);
    // The raw protocol path works too (baseline for the refusals below).
    expect((await rawPurchase(s)).status).toBe(200);
    // Badge agents are untouched at a merchant that accepts external agents.
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }])).status).toBe("paid");
  });

  it("an agent with a badge AND an EVM key needs both: the badge proof and the key's signature", async () => {
    const s = await world({ externalAgent: { badge: true } });
    const b = s.base!;
    expect((await b.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    const r = await rawPurchase(s, { sign: () => undefined });
    expect(r.status).toBe(403);
    expect(r.reasons).toContain("external_proof_missing");
  });

  it("refuses a key that is not bound to the mandate's owner (stolen key re-bound by another account)", async () => {
    for (const badge of [false, true]) {
      const s = await world({ externalAgent: { badge } });
      const b = s.base!;
      const mallory = s.world.createAccount("human").address;
      s.world.registerExternalKey(mallory, b.key, cis8Proof(b.privateKey, s.world.cis8Message(mallory, b.key)), { "signet.payer": mallory });
      const o = await b.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
      expect(o.status).toBe("denied");
      if (o.status === "denied") expect(o.stage).toBe("mandate");
      const r = await rawPurchase(s);
      expect(r.status).toBe(403);
      // No badge: the CIS-8 owner IS the agent's owner, so Ada's mandate no longer matches it.
      // With a badge: Ada still owns the badge, but the key now answers to someone else.
      expect(r.reasons).toContain(badge ? "external_key_not_bound_to_owner" : "mandate_owner_not_badge_owner");
      s.close();
      open = undefined;
    }
  });

  it("refuses a key the owner never bound", async () => {
    const s = await world({ externalAgent: { badge: true } });
    const b = s.base!;
    s.world.cis8.clear();
    const r = await rawPurchase(s);
    expect(r.status).toBe(403);
    expect(r.reasons).toContain("external_key_not_bound");
  });

  it("refuses a wrong signature: another key, or a signature over another order", async () => {
    const s = await world();
    const b = s.base!;
    const other = secp.randomPrivateKey();
    const wrongKey = await rawPurchase(s, { sign: (ctx) => ({ key: b.key, signature: "0x" + hex(secp.personalSign(JSON.stringify(ctx), other)) }) });
    expect(wrongKey.status).toBe(403);
    expect(wrongKey.reasons).toContain("external_signature_invalid");
    const otherOrder = await rawPurchase(s, { sign: (ctx) => signExternal(b.privateKey, b.key, { ...ctx, orderHash: "0".repeat(64) }) });
    expect(otherOrder.status).toBe(403);
    expect(otherOrder.reasons).toContain("external_signature_invalid");
  });

  it("refuses once the owner removes the binding (CIS-8 revoke), even mid-order", async () => {
    const s = await world({ externalAgent: { badge: true } });
    const b = s.base!;
    const r = await rawPurchase(s, { between: () => s.world.revokeExternalKey(s.ada.address, b.key) });
    expect(r.stage).toBe("pay");
    expect(r.status).toBe(403);
    expect(r.reasons).toContain("external_key_not_bound");
    const o = await b.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("denied");
    if (o.status === "denied") expect(o.reasons).toContain("external_key_not_bound");
  });

  it("an external agent with no badge is refused before quoting once its binding is gone", async () => {
    const s = await world();
    s.world.revokeExternalKey(s.ada.address, s.base!.key);
    const r = await rawPurchase(s);
    expect(r).toMatchObject({ stage: "orders", status: 403 });
    expect(r.reasons).toContain("external_key_not_bound");
  });

  it("a merchant without external-agent support refuses them (fail closed)", async () => {
    const s = await world({ externalAgent: { merchantAccepts: false } });
    const o = await s.base!.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("denied");
    if (o.status === "denied") expect(o.reasons.join(" ")).toContain("external_agents_not_accepted");
    const t = await world({ externalAgent: { badge: true, merchantAccepts: false } });
    const r = await rawPurchase(t);
    expect(r.status).toBe(403);
    expect(r.reasons).toContain("external_key_unverifiable");
    s.close();
  });
});
