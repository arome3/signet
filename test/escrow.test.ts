import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { hashOf } from "../src/core/canonical.js";
import {
  authorizeCalldata,
  AUTH_CAPTURE_ESCROW,
  checkEscrowPayment,
  decodePaymentState,
  getHashCalldata,
  orderSalt,
  PAYMENT_INFO_TYPEHASH,
  paymentInfoHash,
  SELECTORS,
  signatureNonce,
  signCaptureInstruction,
  type PaymentInfo,
} from "../src/core/escrow.js";
import { ethAddress, getPublicKey, randomPrivateKey } from "../src/core/secp256k1.js";
import { HOLD_SCHEME, holdExtraIssues } from "../src/core/hold.js";
import { verifyReceipt } from "../src/core/receipt.js";
import { SignetEscrowOperator } from "../src/evm/escrow-operator.js";
import { MockBase } from "../src/mock/base.js";

/**
 * EVM pay on delivery through the official x402 auth-capture escrow (base/commerce-payments v1.1), with
 * Signet's operator run by the arbiter.
 */
const key = () => {
  const priv = randomPrivateKey();
  return { priv: Buffer.from(priv).toString("hex"), address: ethAddress(getPublicKey(priv, false)) };
};

describe("x402 auth-capture EVM binding: hashes as the deployed escrow computes them", () => {
  // Read from AuthCaptureEscrow 0xf968…B19c on Base Sepolia with eth_call (getHash, PAYMENT_INFO_TYPEHASH), 20 Nov 2026.
  const info: PaymentInfo = {
    operator: "0x1111111111111111111111111111111111111111",
    payer: "0x2222222222222222222222222222222222222222",
    receiver: "0x3333333333333333333333333333333333333333",
    token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    maxAmount: "4300000",
    preApprovalExpiry: 1795000000,
    authorizationExpiry: 1795003600,
    refundExpiry: 1795090000,
    minFeeBps: 0,
    maxFeeBps: 0,
    feeReceiver: "0x0000000000000000000000000000000000000000",
    salt: "0x" + "ab".repeat(32),
  };
  it("PaymentInfo hash and the payer-agnostic signature nonce match the contract's getHash", () => {
    expect(PAYMENT_INFO_TYPEHASH).toBe("0xae68ac7ce30c86ece8196b61a7c486d8f0061f575037fbd34e7fe4e2820c6591");
    expect(paymentInfoHash(info, 84532n)).toBe("0x3718f4ee91cd1943957234b210e3448a100da12555357b6f1eda438bd4f6a49d");
    expect(signatureNonce(info, 84532n)).toBe("0xc6cd870e224b624989b258bc9b2d4856791794d8f5612955b58e7791ebb735ac");
    // Another chain or another escrow is another payment.
    expect(paymentInfoHash(info, 8453n)).not.toBe(paymentInfoHash(info, 84532n));
    expect(paymentInfoHash(info, 84532n, "0xBdEA0D1bcC5966192B070Fdf62aB4EF5b4420cff")).not.toBe(paymentInfoHash(info, 84532n));
  });
  it("calldata is the contract's ABI: selector, twelve static words, then the arguments", () => {
    const g = getHashCalldata(info);
    expect(g.slice(0, 10)).toBe(SELECTORS.getHash);
    expect((g.length - 10) / 64).toBe(12);
    const a = authorizeCalldata(info, 4_300_000n, "0x" + "11".repeat(65));
    expect(a.slice(0, 10)).toBe(SELECTORS.authorize);
    // 12 info words, amount, collector, bytes offset (15 * 32), length 65, 3 padded words.
    expect((a.length - 10) / 64).toBe(12 + 3 + 1 + 3);
    expect(BigInt("0x" + a.slice(10 + 14 * 64, 10 + 15 * 64))).toBe(480n);
    expect(decodePaymentState("0x" + "0".repeat(63) + "1" + (5n).toString(16).padStart(64, "0") + "0".repeat(64))).toEqual({ hasCollectedPayment: true, capturableAmount: 5n, refundableAmount: 0n });
  });
});

describe("pay on delivery on Base through the escrow, Signet's operator run by the arbiter", () => {
  const setup = () => {
    const base = new MockBase();
    const agent = key();
    const merchant = key();
    const arbiter = key();
    const operator = new SignetEscrowOperator(arbiter.address, base.escrow(), base.domain);
    base.mint(agent.address, 50_000_000n);
    const orderHash = hashOf({ order: "ord_1", total: "4300000" });
    const until = Date.now() + 3600_000;
    const buyerRail = base.escrowRail(operator, agent.priv, agent.address);
    const shopRail = base.escrowRail(operator);
    const reqFor = () => shopRail.requirements({ payTo: merchant.address, asset: base.usdc, amount: 4_300_000n, hold: { arbiter: "ArbiterConcordiumAcct", until, orderHash, refundUntil: until + 86400_000 } });
    return { base, agent, merchant, arbiter, operator, orderHash, until, buyerRail, shopRail, reqFor };
  };

  it("holds the full amount; the payer's instruction captures what arrived and voids the rest back at once", async () => {
    const t = setup();
    const req = await t.reqFor();
    expect(req.scheme).toBe(HOLD_SCHEME);
    expect(req.extra).toMatchObject({ authCaptureEscrow: AUTH_CAPTURE_ESCROW, captureAuthorizer: t.arbiter.address, operatorType: "delegated", paymentFlow: "escrow", captureMode: "deferred", minFeeBps: 0, maxFeeBps: 0 });
    expect(holdExtraIssues(req.extra as Record<string, unknown>)).toEqual([]);
    const p = await t.buyerRail.createPayment(req);
    expect(p.payload.salt).toBe(orderSalt(t.orderHash));
    expect(await t.shopRail.verify(p, req)).toMatchObject({ isValid: true });
    const s = await t.shopRail.settle(p, req);
    expect(s.success).toBe(true);
    const hash = (s.extensions?.[HOLD_SCHEME] as { lockId: string }).lockId;
    expect(t.base.balance(t.agent.address)).toBe(45_700_000n);
    expect(t.base.balance(t.merchant.address)).toBe(0n); // nothing for the merchant until capture

    // Short delivery: 3.20 of 4.30 arrived. The agent signs for 3.20; the operator captures it and voids 1.10.
    const r = await t.operator.capture(hash, 3_200_000n, signCaptureInstruction(hash, 3_200_000n, t.orderHash, t.agent.priv));
    expect(r.captureTx && r.voidTx).toBeTruthy();
    expect(t.base.balance(t.merchant.address)).toBe(3_200_000n);
    expect(t.base.balance(t.agent.address)).toBe(45_700_000n + 1_100_000n);
    expect(await t.base.escrow().state(hash)).toEqual({ hasCollectedPayment: true, capturableAmount: 0n, refundableAmount: 3_200_000n });

    // The receipt's hold checks out on chain like a Concordium lock: same payer, payee, token, amount, order.
    const receipt = { v: 1, orderId: "ord_1", orderHash: t.orderHash, paid: req.amount, asset: req.asset, network: req.network, txHash: s.transaction, buyer: "eip155:84532:" + t.agent.address, payer: t.agent.address, merchant: "Shop", payTo: t.merchant.address, settledAt: new Date().toISOString(), hold: { lockId: hash, until: new Date(t.until).toISOString() } };
    const chain = { network: t.base.network, registeredData: async () => undefined, transfers: async (h: string) => t.base.transfers(h), lockFunding: async (h: string) => t.base.lockFunding(h) };
    const deps = { registry: { check: async () => ({ found: false }) }, verifier: {}, chain, listedPayTo: () => t.merchant.address } as unknown as Parameters<typeof verifyReceipt>[1];
    const proof = { receipt, entry: {}, anchor: {}, path: [] } as unknown as Parameters<typeof verifyReceipt>[0];
    expect((await verifyReceipt(proof, deps)).checks.payment_on_chain).toEqual({ ok: true });
    const other = { ...proof, receipt: { ...receipt, orderHash: hashOf({ other: 1 }) } } as typeof proof;
    expect((await verifyReceipt(other, deps)).checks.payment_on_chain).toEqual({ ok: false, detail: "hold_not_for_order" });
  });

  it("the merchant cannot take more than the payer signs for, nor capture on its own", async () => {
    const t = setup();
    const req = await t.reqFor();
    const s = await t.shopRail.settle(await t.buyerRail.createPayment(req), req);
    const hash = (s.extensions?.[HOLD_SCHEME] as { lockId: string }).lockId;
    // An instruction signed by the merchant (or anyone but the payer) is refused.
    await expect(t.operator.capture(hash, 4_300_000n, signCaptureInstruction(hash, 4_300_000n, t.orderHash, t.merchant.priv))).rejects.toThrow("capture_not_signed_by_payer");
    // The payer's instruction for 3.20 cannot be replayed for 4.30.
    const sig = signCaptureInstruction(hash, 3_200_000n, t.orderHash, t.agent.priv);
    await expect(t.operator.capture(hash, 4_300_000n, sig)).rejects.toThrow("capture_not_signed_by_payer");
    // The escrow itself only lets the operator capture: the merchant calling it directly reverts.
    const info = t.operator.info(hash)!;
    await expect(t.base.escrow().capture(t.merchant.address, info, 4_300_000n)).rejects.toThrow("InvalidSender");
    // More than the hold is refused.
    await expect(t.operator.capture(hash, 5_000_000n, signCaptureInstruction(hash, 5_000_000n, t.orderHash, t.agent.priv))).rejects.toThrow("capture_exceeds_hold");
  });

  it("if nobody captures, the payer reclaims after the capture deadline, and capture is then impossible", async () => {
    const t = setup();
    const req = await t.reqFor();
    const s = await t.shopRail.settle(await t.buyerRail.createPayment(req), req);
    const hash = (s.extensions?.[HOLD_SCHEME] as { lockId: string }).lockId;
    const info = t.operator.info(hash)!;
    await expect(t.base.escrow().reclaim(t.agent.address, info)).rejects.toThrow("BeforeAuthorizationExpiry");
    t.base.setChainTime(() => info.authorizationExpiry);
    await expect(t.operator.capture(hash, 1n, signCaptureInstruction(hash, 1n, t.orderHash, t.agent.priv))).rejects.toThrow("AfterAuthorizationExpiry");
    await t.base.escrow().reclaim(t.agent.address, info);
    expect(t.base.balance(t.agent.address)).toBe(50_000_000n);
  });

  it("refuses payloads Signet's operator must not collect: merchant as operator, fees, another order, a tampered field, a replay", async () => {
    const t = setup();
    const req = await t.reqFor();
    const p = await t.buyerRail.createPayment(req);
    const check = (pp: PaymentPayload, rr: PaymentRequirements = req) => checkEscrowPayment(t.base.domain, pp, rr, { expectedOperator: t.arbiter.address });
    expect(check(p)).toMatchObject({ ok: true });
    const withExtra = (x: Record<string, unknown>) => ({ ...req, extra: { ...req.extra, ...x } }) as PaymentRequirements;
    expect(check(p, withExtra({ captureAuthorizer: t.merchant.address }))).toMatchObject({ ok: false, reason: "escrow_operator_not_arbiter" });
    expect(check(p, withExtra({ maxFeeBps: 100 }))).toMatchObject({ ok: false, reason: "escrow_fee_not_zero" });
    expect(check(p, withExtra({ hold: { ...(req.extra as { hold: object }).hold, orderHash: hashOf({ other: 1 }) } }))).toMatchObject({ ok: false, reason: "escrow_salt_not_order" });
    // The merchant edits the deadline after the payer signed: the nonce no longer matches.
    expect(check(p, withExtra({ refundDeadline: Number((req.extra as { refundDeadline: number }).refundDeadline) + 1 }))).toMatchObject({ ok: false, reason: "invalid_auth_capture_evm_nonce_mismatch" });
    expect(check(p, { ...req, payTo: t.merchant.address.replace(/.$/, (c) => (c === "0" ? "1" : "0")) })).toMatchObject({ ok: false, reason: "invalid_auth_capture_evm_nonce_mismatch" });
    // A signature by someone else for the payer's address.
    const forged = { ...p, payload: { ...p.payload, authorization: { ...(p.payload.authorization as object), from: t.merchant.address } } } as PaymentPayload;
    expect(check(forged)).toMatchObject({ ok: false, reason: "bad_authorization_signature" });
    // Collected once; the same payload again is refused by the escrow.
    expect((await t.shopRail.settle(p, req)).success).toBe(true);
    expect(await t.shopRail.settle(p, req)).toMatchObject({ success: false, errorReason: "PaymentAlreadyCollected" });
  });

  it("a payer that is a 1-of-n Safe: its owner's signatures authorize and capture", async () => {
    const base = new MockBase();
    const owner = key();
    const safe = base.createWallet([owner.address]);
    const arbiter = key();
    const operator = new SignetEscrowOperator(arbiter.address, base.escrow(), base.domain, base.walletReader());
    base.mint(safe, 10_000_000n);
    const orderHash = hashOf({ order: "safe" });
    const shop = base.escrowRail(operator);
    const req = await shop.requirements({ payTo: "0x" + "ca".repeat(20), asset: base.usdc, amount: 2_000_000n, hold: { arbiter: "A", until: Date.now() + 3600_000, orderHash } });
    // The Safe's owner signs for the Safe (as XDC AI's agents pay); checked by the wallet (ERC-1271) at collect.
    const { createEscrowPayment } = await import("../src/core/escrow.js");
    const p = createEscrowPayment(base.domain, req, { privateKeyHex: owner.priv, address: safe });
    expect(checkEscrowPayment(base.domain, p, req, { expectedOperator: arbiter.address })).toMatchObject({ ok: false, reason: "bad_authorization_signature" });
    expect(checkEscrowPayment(base.domain, p, req, { expectedOperator: arbiter.address, contractSignatureVerified: true })).toMatchObject({ ok: true, payer: safe });
    const c = checkEscrowPayment(base.domain, p, req, { contractSignatureVerified: true });
    if (!c.ok) throw new Error(c.reason);
    const tx = await base.escrow().authorize(arbiter.address, c.info, 2_000_000n, String(p.payload.signature));
    expect(base.lockFunding(tx)?.owner).toBe(safe);
    // Register the hold with the operator as it would after its own authorize, then capture on the owner's instruction.
    (operator as unknown as { held: Map<string, unknown> }).held.set(c.hash.toLowerCase(), { info: c.info, terms: (req.extra as { hold: unknown }).hold });
    await operator.capture(c.hash, 2_000_000n, signCaptureInstruction(c.hash, 2_000_000n, orderHash, owner.priv));
    expect(base.balance("0x" + "ca".repeat(20))).toBe(2_000_000n);
  });
});

describe("end to end: a Concordium-governed agent pays BaseCafe on delivery through the escrow", () => {
  const run = async (o: { short?: string[]; operatorInOffer?: "same" | "other" } = {}) => {
    const { buildMockScenario, baseCafeOnDelivery } = await import("../demo/scenario.js");
    const { externalAddress } = await import("../src/core/external-agent.js");
    const chain = new MockBase();
    const arbiter = key();
    const operator = new SignetEscrowOperator(arbiter.address, chain.escrow(), chain.domain, chain.walletReader());
    const cafe = baseCafeOnDelivery(chain, operator, () => o.short ?? []);
    // A merchant naming another operator in its offers than the one its escrow requirements ask for.
    if (o.operatorInOffer === "other") cafe.evm.escrow.operator = key().address;
    const s = await buildMockScenario({ externalAgent: { onBase: chain, escrow: operator }, extraShops: [cafe] });
    return { s, chain, operator, payer: externalAddress(s.base!.key), cafeUrl: s.extra.basecafe.url, shop: "0x" + "ca".repeat(20) };
  };

  it("full delivery: held at purchase, captured in full on delivery, every step checked", async () => {
    const t = await run();
    try {
      const before = t.chain.balance(t.payer);
      const o = await t.s.base!.buyer.purchase(t.cafeUrl, [{ sku: "coffee", qty: 2 }]);
      if (o.status !== "paid") throw new Error(`${o.status}: ${(o as { reasons?: string[] }).reasons?.join(",")}`);
      expect(o.receipt.hold?.lockId).toMatch(/^0x[0-9a-f]{64}$/);
      expect(t.chain.balance(t.payer)).toBe(before - 7_000_000n);
      expect(t.chain.balance(t.shop)).toBe(0n);
      const d = await t.s.base!.buyer.settleDelivery(o.receipt.orderId);
      expect(d.reasons ?? []).toEqual([]);
      expect(d).toMatchObject({ status: "paid_on_delivery", failed: [], capture: { captured: "7000000", released: "0" } });
      expect(t.chain.balance(t.shop)).toBe(7_000_000n);
      expect(d.record?.hold).toMatchObject({ captured: "7000000" });
    } finally {
      t.s.close();
    }
  }, 30_000);

  it("short delivery: the agent signs for what arrived; the rest is back at once, no complaint needed", async () => {
    const t = await run({ short: ["coffee"] });
    try {
      const before = t.chain.balance(t.payer);
      const o = await t.s.base!.buyer.purchase(t.cafeUrl, [{ sku: "coffee", qty: 2 }]);
      if (o.status !== "paid") throw new Error(`${o.status}: ${(o as { reasons?: string[] }).reasons?.join(",")}`);
      const d = await t.s.base!.buyer.settleDelivery(o.receipt.orderId);
      expect(d).toMatchObject({ status: "paid_on_delivery", failed: ["missing:coffee:1"], capture: { captured: "3500000", released: "3500000" } });
      expect(t.chain.balance(t.shop)).toBe(3_500_000n);
      expect(t.chain.balance(t.payer)).toBe(before - 3_500_000n);
      expect(d.record?.hold).toMatchObject({ captured: "3500000" });
      expect(await t.chain.escrow().state(o.receipt.hold!.lockId)).toEqual({ hasCollectedPayment: true, capturableAmount: 0n, refundableAmount: 3_500_000n });
    } finally {
      t.s.close();
    }
  }, 30_000);

  it("the agent refuses to pay into an escrow whose operator is not the one the signed offer names", async () => {
    const t = await run({ operatorInOffer: "other" });
    try {
      const before = t.chain.balance(t.payer);
      const o = await t.s.base!.buyer.purchase(t.cafeUrl, [{ sku: "coffee", qty: 1 }]);
      expect(o.status).toBe("denied");
      expect((o as { reasons: string[] }).reasons).toContain("hold_operator_not_promised");
      expect(t.chain.balance(t.payer)).toBe(before);
    } finally {
      t.s.close();
    }
  }, 30_000);
});
