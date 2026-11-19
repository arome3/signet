import { describe, expect, it } from "vitest";
import { addressTopic, AUTHORIZATION_USED_TOPIC, evmOrderNonce, TRANSFER_TOPIC, USDC_BASE_SEPOLIA } from "../src/core/evm.js";
import { BASE_SEPOLIA_DOMAIN, BaseChainReader, BaseLogsSpendReader, BaseRpc, FacilitatorRail } from "../src/evm/live.js";

/** The live Base adapters against a fake JSON-RPC node and a fake facilitator: parsing, and failing closed. */
const AGENT = "0x" + "ab".repeat(20);
const SHOP = "0x" + "ca".repeat(20);

function fakeNode(handlers: Record<string, (params: any[]) => unknown>): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    const h = handlers[method];
    if (!h) return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { message: `no ${method}` } }));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: h(params) }));
  }) as typeof fetch;
}

describe("live Base adapters (JSON-RPC, x402 facilitator)", () => {
  it("event topics are the standard ones (ERC-20 Transfer, USDC AuthorizationUsed)", () => {
    expect(TRANSFER_TOPIC).toBe("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
    expect(AUTHORIZATION_USED_TOPIC).toBe("0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5");
  });

  it("spend reader: sums the agent's outgoing USDC from logs, by real block time, in bounded windows", async () => {
    const now = Date.now();
    const seenRanges: [bigint, bigint][] = [];
    const node = fakeNode({
      eth_blockNumber: () => "0x2710", // 10000
      eth_getBlockByNumber: ([b]) => ({ timestamp: "0x" + Math.floor((now - (10000 - Number(BigInt(b))) * 2000) / 1000).toString(16) }),
      eth_getLogs: ([q]) => {
        expect(q.address).toBe(USDC_BASE_SEPOLIA.address);
        expect(q.topics).toEqual([TRANSFER_TOPIC, addressTopic(AGENT)]);
        seenRanges.push([BigInt(q.fromBlock), BigInt(q.toBlock)]);
        const logs = [{ blockNumber: "0x26fc", data: "0x" + (3_500_000n).toString(16) }, { blockNumber: "0x1", data: "0x" + (9_000_000n).toString(16) }];
        return logs.filter((l) => BigInt(l.blockNumber) >= BigInt(q.fromBlock) && BigInt(l.blockNumber) <= BigInt(q.toBlock));
      },
    });
    const r = new BaseLogsSpendReader(new BaseRpc("http://node", node), { window: 1000 });
    const t = await r.transfersFrom(AGENT, USDC_BASE_SEPOLIA.address, now - 3_600_000);
    expect(t?.map((x) => x.amount)).toEqual([3_500_000n]); // the old one (block 1) is outside the hour
    expect(seenRanges.every(([a, b]) => b - a < 1000n)).toBe(true);
  });

  it("spend reader fails closed on any RPC error", async () => {
    const r = new BaseLogsSpendReader(new BaseRpc("http://node", fakeNode({ eth_blockNumber: () => "0x10" })));
    expect(await r.transfersFrom(AGENT, USDC_BASE_SEPOLIA.address, 0)).toBeUndefined();
  });

  it("chain reader: the transfer and its EIP-3009 nonce from the receipt; a failed transaction is not a payment", async () => {
    const nonce = evmOrderNonce("ab".repeat(32));
    const ok = { status: "0x1", logs: [
      { address: USDC_BASE_SEPOLIA.address, topics: [AUTHORIZATION_USED_TOPIC, addressTopic(AGENT), nonce], data: "0x" },
      { address: USDC_BASE_SEPOLIA.address, topics: [TRANSFER_TOPIC, addressTopic(AGENT), addressTopic(SHOP)], data: "0x" + (7_000_000n).toString(16) },
    ] };
    const reader = (rc: unknown) => new BaseChainReader(new BaseRpc("http://node", fakeNode({ eth_getTransactionReceipt: () => rc })));
    expect(await reader(ok).transfers("0x01")).toEqual([{ from: AGENT, to: SHOP, asset: USDC_BASE_SEPOLIA.address, amount: "7000000", authNonce: nonce }]);
    expect(await reader({ ...ok, status: "0x0" }).transfers("0x01")).toBeUndefined();
  });

  it("facilitator rail: Signet's own checks first (a wrong payee never reaches the facilitator), then verify/settle", async () => {
    const { ethAddress, getPublicKey, randomPrivateKey } = await import("../src/core/secp256k1.js");
    const pk = Buffer.from(randomPrivateKey()).toString("hex");
    const from = ethAddress(getPublicKey(Buffer.from(pk, "hex"), false));
    const calls: string[] = [];
    const fac = (async (url: URL | string, init?: RequestInit) => {
      calls.push(String(url).split("/").pop()!);
      const body = JSON.parse(String(init?.body));
      expect(body.paymentRequirements.payTo).toBe(SHOP);
      return new Response(JSON.stringify(String(url).endsWith("verify") ? { isValid: true, payer: from } : { success: true, transaction: "0xfeed", network: "eip155:84532", payer: from }));
    }) as typeof fetch;
    const rail = new FacilitatorRail({ facilitatorUrl: "https://facilitator.example", signer: { privateKeyHex: pk, address: from }, fetch: fac });
    const req = await rail.requirements({ payTo: SHOP, asset: USDC_BASE_SEPOLIA.address, amount: 2_500_000n, memo: "signet:" + "cd".repeat(32) });
    const p = await rail.createPayment(req);
    expect((await rail.verify(p, { ...req, payTo: "0x" + "ee".repeat(20) })).isValid).toBe(false);
    expect(calls).toEqual([]);
    expect(await rail.settle(p, req)).toMatchObject({ success: true, transaction: "0xfeed" });
    expect(calls).toEqual(["verify", "settle"]);
  });
});

describe("XDC (the network XDC AI settles on): same adapters, token domain read from the chain", () => {
  const abi = (s: string) => "0x" + (32n).toString(16).padStart(64, "0") + BigInt(Buffer.byteLength(s)).toString(16).padStart(64, "0") + Buffer.from(s).toString("hex").padEnd(64, "0");
  const node = (chainId: string, name: string, version: string) =>
    fakeNode({ eth_chainId: () => chainId, eth_call: ([q]) => (q.data === "0x06fdde03" ? abi(name) : abi(version)) });

  it("reads USDC's EIP-712 domain on XDC and pays with it (network eip155:50, xdcscan links)", async () => {
    const { readTokenDomain } = await import("../src/evm/live.js");
    const { XDC_MAINNET, EVM_NETWORKS } = await import("../src/core/evm.js");
    const d = await readTokenDomain(new BaseRpc("http://node", node("0x32", "USDC", "2")), XDC_MAINNET);
    expect(d).toEqual({ name: "USDC", version: "2", chainId: 50n, verifyingContract: EVM_NETWORKS[XDC_MAINNET].usdc!.address });
    const rail = new FacilitatorRail({ facilitatorUrl: EVM_NETWORKS[XDC_MAINNET].facilitator!, network: XDC_MAINNET, domain: d });
    const req = await rail.requirements({ payTo: SHOP, asset: d.verifyingContract, amount: 1_000_000n });
    expect(req).toMatchObject({ scheme: "exact", network: "eip155:50", extra: { name: "USDC", version: "2" } });
    expect(rail.explorerTx("0xab")).toBe("https://xdcscan.io/tx/0xab");
  });

  it("refuses a node on another chain, a token whose name differs from the published one, and a missing domain", async () => {
    const { readTokenDomain } = await import("../src/evm/live.js");
    const { XDC_MAINNET, XDC_APOTHEM } = await import("../src/core/evm.js");
    await expect(readTokenDomain(new BaseRpc("http://node", node("0x14a34", "USDC", "2")), XDC_MAINNET)).rejects.toThrow(/not XDC Network/);
    await expect(readTokenDomain(new BaseRpc("http://node", node("0x32", "USD Coin", "2")), XDC_MAINNET)).rejects.toThrow(/differs/);
    await expect(readTokenDomain(new BaseRpc("http://node", node("0x33", "USDC", "2")), XDC_APOTHEM)).rejects.toThrow(/no USDC published/);
    expect(() => new FacilitatorRail({ facilitatorUrl: "https://f.example", network: XDC_MAINNET })).toThrow(/token domain/);
  });
});

describe("smart-wallet payers (a Safe, as XDC AI wallets are): ERC-1271 checked on chain", () => {
  it("accepts an authorization the wallet contract approves, and refuses when it does not or has no code", async () => {
    const { ethAddress, getPublicKey, randomPrivateKey } = await import("../src/core/secp256k1.js");
    const { isValidContractSignature } = await import("../src/evm/live.js");
    const { authorizationDigest } = await import("../src/core/evm.js");
    const SAFE = "0x" + "5a".repeat(20);
    const pk = Buffer.from(randomPrivateKey()).toString("hex");
    const ownerKey = { privateKeyHex: pk, address: ethAddress(getPublicKey(Buffer.from(pk, "hex"), false)) };
    // The session key signs, but the payment is from the Safe: an EOA check alone must refuse it.
    const signing = new FacilitatorRail({ facilitatorUrl: "https://f.example", signer: ownerKey });
    const req = await signing.requirements({ payTo: SHOP, asset: USDC_BASE_SEPOLIA.address, amount: 1_000_000n });
    const p = await signing.createPayment(req);
    (p.payload.authorization as { from: string }).from = SAFE;
    const digestHex = Buffer.from(authorizationDigest(p.payload.authorization as any, BASE_SEPOLIA_DOMAIN)).toString("hex");
    const fac = (async (url: URL | string) => new Response(JSON.stringify(String(url).endsWith("verify") ? { isValid: true, payer: SAFE } : { success: true }))) as typeof fetch;
    const node = (approve: boolean, code = "0x6080") =>
      new BaseRpc("http://node", fakeNode({ eth_getCode: () => code, eth_call: ([q]) => (approve && q.to === SAFE && q.data.startsWith("0x1626ba7e" + digestHex) ? "0x1626ba7e" + "0".repeat(56) : "0x" + "0".repeat(64)) }));
    const rail = (rpc?: BaseRpc) => new FacilitatorRail({ facilitatorUrl: "https://f.example", fetch: fac, ...(rpc ? { rpc } : {}) });
    expect((await rail().verify(p, req)).invalidReason).toBe("bad_authorization_signature");
    expect(await rail(node(true)).verify(p, req)).toMatchObject({ isValid: true, payer: SAFE });
    expect((await rail(node(false)).verify(p, req)).isValid).toBe(false);
    expect((await rail(node(true, "0x")).verify(p, req)).isValid).toBe(false);
    expect(await isValidContractSignature(node(true), "not-an-address", new Uint8Array(32), "0x00")).toBe(false);
  });
});

describe("live reads of x402 auth-capture escrow holds (PaymentAuthorized, paymentState)", () => {
  it("decodes the hold an authorize funded, and the escrow's state; fails closed on anything else", async () => {
    const { AUTH_CAPTURE_ESCROW, ESCROW_TOPICS, encodePaymentInfo, paymentInfoHash, orderSalt } = await import("../src/core/escrow.js");
    const info = { operator: "0x" + "a1".repeat(20), payer: AGENT, receiver: SHOP, token: USDC_BASE_SEPOLIA.address, maxAmount: "4300000", preApprovalExpiry: 1795000000, authorizationExpiry: 1795003600, refundExpiry: 1795090000, minFeeBps: 0, maxFeeBps: 0, feeReceiver: "0x" + "00".repeat(20), salt: orderSalt("ab".repeat(32)) };
    const hash = paymentInfoHash(info, 84532n);
    const data = "0x" + encodePaymentInfo(info).toString("hex") + (4_300_000n).toString(16).padStart(64, "0") + "00".repeat(12) + "8612dfdc421f80336cd14e8ef9cb1e765db5ab88";
    const rc = { status: "0x1", logs: [{ address: AUTH_CAPTURE_ESCROW, topics: [ESCROW_TOPICS.PaymentAuthorized, hash], data }] };
    const state = "0x" + "0".repeat(63) + "1" + (4_300_000n).toString(16).padStart(64, "0") + "0".repeat(64);
    const reader = (r: unknown) => new BaseChainReader(new BaseRpc("http://node", fakeNode({ eth_getTransactionReceipt: () => r, eth_call: () => state })));
    expect(await reader(rc).lockFunding("0x01")).toEqual({ lockId: hash, operator: info.operator, owner: AGENT, recipients: [SHOP], token: USDC_BASE_SEPOLIA.address.toLowerCase(), order: info.salt, amount: "4300000" });
    expect(await reader(rc).escrowState(hash)).toEqual({ hasCollectedPayment: true, capturableAmount: 4_300_000n, refundableAmount: 0n });
    // A look-alike event from another contract, a failed transaction, or another token: not a hold.
    expect(await reader({ ...rc, logs: [{ ...rc.logs[0], address: "0x" + "99".repeat(20) }] }).lockFunding("0x01")).toBeUndefined();
    expect(await reader({ ...rc, status: "0x0" }).lockFunding("0x01")).toBeUndefined();
    const otherToken = "0x" + encodePaymentInfo({ ...info, token: "0x" + "77".repeat(20) }).toString("hex") + data.slice(2 + 12 * 64);
    expect(await reader({ ...rc, logs: [{ ...rc.logs[0], data: otherToken }] }).lockFunding("0x01")).toBeUndefined();
  });
});
