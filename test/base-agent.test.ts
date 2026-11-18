import { afterEach, describe, expect, it } from "vitest";
import { baseCafe, buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { evmOrderNonce, USDC_BASE_SEPOLIA } from "../src/core/evm.js";
import { externalAddress } from "../src/core/external-agent.js";
import { MockBase } from "../src/mock/base.js";

/**
 * Cross-chain: an agent whose identity, mandate and Stop live on Concordium pays a Concordium-verified
 * merchant in USDC on Base (x402 exact, EIP-3009), from the very key its owner bound in CIS-8.
 */
describe("external agent paying on Base, governed from Concordium", () => {
  let s: Scenario;
  let chain: MockBase;
  afterEach(() => s?.close());
  const setup = async (approve = false) => {
    chain = new MockBase();
    s = await buildMockScenario({ externalAgent: { onBase: chain }, extraShops: [baseCafe(chain)], approve });
    return { agent: s.base!, cafeUrl: s.extra.basecafe.url, from: externalAddress(s.base!.key) };
  };

  it("pays BaseCafe in USDC on Base from its own key; the transfer names the order on chain", async () => {
    const { agent, cafeUrl, from } = await setup();
    const before = chain.balance(from);
    const o = await agent.buyer.purchase(cafeUrl, [{ sku: "coffee", qty: 2 }]);
    if (o.status !== "paid") throw new Error(o.reasons.join());
    expect(o.receipt.asset).toBe(USDC_BASE_SEPOLIA.address);
    expect(chain.balance(from)).toBe(before - USDR(7));
    expect(chain.balance("0x" + "ca".repeat(20))).toBe(USDR(7));
    const log = chain.logs.at(-1)!;
    expect(log.nonce).toBe(evmOrderNonce(o.receipt.orderHash));
    // The token contract itself refuses to pay the same order twice (EIP-3009 nonces are single-use).
    expect(() => chain.transferWithAuthorization({ from, to: log.to, value: "1", validAfter: "0", validBefore: "9999999999", nonce: log.nonce }, "0x" + "00".repeat(65))).toThrow();
  });

  it("one daily limit, counted from Base's public logs: a lying agent is still stopped by the merchant", async () => {
    const { agent, cafeUrl } = await setup();
    for (let i = 0; i < 2; i++) expect((await agent.buyer.purchase(cafeUrl, [{ sku: "coffee", qty: 5 }])).status).toBe("paid"); // 35 of 50
    for (const k of ["spentToday", "reservedToday"]) (agent.buyer as unknown as Record<string, () => bigint>)[k] = () => 0n;
    const o = await agent.buyer.purchase(cafeUrl, [{ sku: "coffee", qty: 5 }]); // 52.50 > 50
    expect(o.status).toBe("denied");
    expect(chain.logs).toHaveLength(2);
  });

  it("Stop on Concordium (revoking the key's CIS-8 binding) stops the next payment on Base", async () => {
    const { agent, cafeUrl } = await setup();
    expect((await agent.buyer.purchase(cafeUrl, [{ sku: "coffee", qty: 1 }])).status).toBe("paid");
    s.world.revokeExternalKey(s.ada.address, agent.key);
    const o = await agent.buyer.purchase(cafeUrl, [{ sku: "coffee", qty: 1 }]);
    expect(o.status).toBe("denied");
    expect(o.status === "denied" && o.reasons.join()).toMatch(/external_key_(revoked|not_bound)/);
    expect(chain.logs).toHaveLength(1);
  });
});

describe("EIP-712 / EIP-3009 (core/evm.ts)", () => {
  it("type hashes match USDC FiatTokenV2's constants; a signature recovers to its signer; tampering does not", async () => {
    const { EIP712_DOMAIN_TYPEHASH, TRANSFER_WITH_AUTHORIZATION_TYPEHASH, authorizationSigner, signAuthorization } = await import("../src/core/evm.js");
    const { ethAddress, getPublicKey, randomPrivateKey } = await import("../src/core/secp256k1.js");
    expect(EIP712_DOMAIN_TYPEHASH).toBe("0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f");
    expect(TRANSFER_WITH_AUTHORIZATION_TYPEHASH).toBe("0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267");
    const pk = Buffer.from(randomPrivateKey()).toString("hex");
    const from = ethAddress(getPublicKey(Buffer.from(pk, "hex"), false));
    const d = { name: "USDC", version: "2", chainId: 84532n, verifyingContract: USDC_BASE_SEPOLIA.address };
    const a = { from, to: "0x" + "11".repeat(20), value: "1000000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "22".repeat(32) };
    const sig = signAuthorization(a, d, pk);
    expect(authorizationSigner(a, d, sig)?.toLowerCase()).toBe(from.toLowerCase());
    expect(authorizationSigner({ ...a, value: "2000000" }, d, sig)?.toLowerCase()).not.toBe(from.toLowerCase());
    expect(authorizationSigner(a, { ...d, chainId: 8453n }, sig)?.toLowerCase()).not.toBe(from.toLowerCase());
  });
});

describe("a Base receipt verifies like any other", () => {
  it("anchored on Concordium, paid on Base: the payee is the listed address, the order is the EIP-3009 nonce", async () => {
    const { anchorPending } = await import("../src/core/anchor.js");
    const { fetchReceiptProof } = await import("../src/buyer/agent.js");
    const { verifyReceipt } = await import("../src/core/receipt.js");
    const chain = new MockBase();
    const s = await buildMockScenario({ externalAgent: { onBase: chain }, extraShops: [baseCafe(chain)] });
    try {
      const o = await s.base!.buyer.purchase(s.extra.basecafe.url, [{ sku: "coffee", qty: 1 }]);
      if (o.status !== "paid") throw new Error(o.reasons.join());
      // BaseCafe anchors its ledger on Concordium, as any merchant does; then the receipt has its proof.
      const cafe = s.extra.basecafe;
      await anchorPending(cafe.ledger, s.world.anchorSink(cafe.account), cafe.badge);
      const proof = await fetchReceiptProof(cafe.url, o.receipt.orderId);
      if (!proof) throw new Error("no receipt proof after anchoring");
      const concordium = s.world.chainReader();
      const deps = {
        registry: s.world.registry(),
        verifier: s.world.verifier(),
        chain: { network: chain.network, registeredData: concordium.registeredData, transfers: async (h: string) => chain.transfers(h) },
        listedPayTo: (_badge: string, network: string) => (network === chain.network ? "0x" + "ca".repeat(20) : undefined),
      };
      expect((await verifyReceipt(proof, deps)).checks.payment_on_chain).toMatchObject({ ok: true });
      expect((await verifyReceipt(proof, { ...deps, listedPayTo: () => undefined })).checks.payment_on_chain).toMatchObject({ ok: false });
    } finally {
      s.close();
    }
  });
});
