import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { randomHex } from "../core/canonical.js";
import {
  authorizationSigner,
  BASE_SEPOLIA,
  evmOrderNonce,
  sameAddress,
  signAuthorization,
  USDC_BASE_SEPOLIA,
  type Eip712Domain,
  type EvmSpendReader,
  type TransferAuthorization,
} from "../core/evm.js";
import type { PaymentRail } from "../core/types.js";

/**
 * Base (Sepolia) offline: USDC with EIP-3009 transferWithAuthorization semantics (signature by `from`,
 * validity window, single-use nonces, balance) and public Transfer logs. The x402 `exact` EVM scheme on
 * top: requirements name USDC and the payee; the payload is the signed authorization.
 */
export class MockBase {
  readonly network = BASE_SEPOLIA;
  readonly usdc = USDC_BASE_SEPOLIA.address;
  readonly domain: Eip712Domain = { name: USDC_BASE_SEPOLIA.name, version: USDC_BASE_SEPOLIA.version, chainId: 84532n, verifyingContract: USDC_BASE_SEPOLIA.address };
  private readonly balances = new Map<string, bigint>();
  private readonly usedNonces = new Set<string>();
  /** Transfer logs: what any merchant can read about any address. */
  readonly logs: { txHash: string; from: string; to: string; value: bigint; nonce: string; time: number }[] = [];

  private key = (a: string) => a.toLowerCase();
  balance(a: string): bigint {
    return this.balances.get(this.key(a)) ?? 0n;
  }
  mint(a: string, v: bigint) {
    this.balances.set(this.key(a), this.balance(a) + v);
  }

  /** transferWithAuthorization, as the USDC contract runs it. Throws like a reverted transaction. */
  transferWithAuthorization(a: TransferAuthorization, signature: string): string {
    if (!sameAddress(authorizationSigner(a, this.domain, signature), a.from)) throw new Error("invalid_signature");
    const now = Math.floor(Date.now() / 1000);
    if (now <= Number(a.validAfter)) throw new Error("authorization_not_yet_valid");
    if (now >= Number(a.validBefore)) throw new Error("authorization_expired");
    const n = this.key(a.from) + ":" + a.nonce.toLowerCase();
    if (this.usedNonces.has(n)) throw new Error("authorization_used");
    const v = BigInt(a.value);
    if (this.balance(a.from) < v) throw new Error("transfer_amount_exceeds_balance");
    this.usedNonces.add(n);
    this.balances.set(this.key(a.from), this.balance(a.from) - v);
    this.mint(a.to, v);
    const txHash = "0x" + randomHex(32);
    this.logs.push({ txHash, from: a.from, to: a.to, value: v, nonce: a.nonce, time: Date.now() });
    return txHash;
  }

  spendReader(): EvmSpendReader {
    return {
      transfersFrom: async (address, token, sinceMs) =>
        sameAddress(token, this.usdc) ? this.logs.filter((l) => sameAddress(l.from, address) && l.time >= sinceMs).map((l) => ({ amount: l.value, time: l.time })) : [],
    };
  }

  /** Transfers in a transaction (for receipts): the authorization nonce stands in for a memo. */
  transfers(txHash: string) {
    const l = this.logs.find((x) => x.txHash === txHash);
    return l ? [{ from: l.from, to: l.to, asset: this.usdc, amount: l.value.toString(), authNonce: l.nonce }] : undefined;
  }

  /** x402 exact on EVM. With a signing key, the buyer side; the merchant side needs none. */
  rail(signerKeyHex?: string, signerAddress?: string): PaymentRail {
    const base = this;
    return {
      network: BASE_SEPOLIA,
      async requirements({ payTo, asset, amount, memo, maxTimeoutSeconds = 120 }) {
        if (!sameAddress(asset, base.usdc)) throw new Error(`asset ${asset} is not USDC on ${BASE_SEPOLIA}`);
        return {
          scheme: "exact",
          network: BASE_SEPOLIA,
          asset: base.usdc,
          amount: amount.toString(),
          payTo,
          maxTimeoutSeconds,
          extra: { name: base.domain.name, version: base.domain.version, ...(memo ? { memo } : {}) },
        } as PaymentRequirements;
      },
      async createPayment(req) {
        if (!signerKeyHex || !signerAddress) throw new Error("rail has no signer");
        const memo = typeof req.extra?.memo === "string" ? req.extra.memo : undefined;
        const now = Math.floor(Date.now() / 1000);
        const authorization: TransferAuthorization = {
          from: signerAddress,
          to: req.payTo,
          value: req.amount,
          validAfter: String(now - 60),
          validBefore: String(now + (req.maxTimeoutSeconds ?? 120)),
          // The order, named on chain (and single-use by the token contract).
          nonce: memo?.startsWith("signet:") ? evmOrderNonce(memo.slice("signet:".length)) : "0x" + randomHex(32),
        };
        return { x402Version: 2, accepted: req, payload: { authorization, signature: signAuthorization(authorization, base.domain, signerKeyHex) } } as PaymentPayload;
      },
      async verify(p, req): Promise<VerifyResponse> {
        const a = p.payload?.authorization as TransferAuthorization | undefined;
        const sig = p.payload?.signature as string | undefined;
        if (!a || !sig) return { isValid: false, invalidReason: "malformed_payload" };
        const signer = authorizationSigner(a, base.domain, sig);
        if (!sameAddress(signer, a.from)) return { isValid: false, invalidReason: "bad_authorization_signature", payer: a.from };
        if (!sameAddress(a.to, req.payTo)) return { isValid: false, invalidReason: "wrong_recipient", payer: a.from };
        if (a.value !== req.amount) return { isValid: false, invalidReason: "wrong_amount", payer: a.from };
        if (typeof req.extra?.memo === "string" && req.extra.memo.startsWith("signet:") && a.nonce.toLowerCase() !== evmOrderNonce(req.extra.memo.slice(7)).toLowerCase())
          return { isValid: false, invalidReason: "memo_mismatch", payer: a.from };
        const now = Math.floor(Date.now() / 1000);
        if (now >= Number(a.validBefore) || now <= Number(a.validAfter)) return { isValid: false, invalidReason: "outside_validity_window", payer: a.from };
        if (base.balance(a.from) < BigInt(a.value)) return { isValid: false, invalidReason: "insufficient_funds", payer: a.from };
        return { isValid: true, payer: a.from };
      },
      async settle(p, req): Promise<SettleResponse> {
        const v = await this.verify(p, req);
        if (!v.isValid) return { success: false, errorReason: v.invalidReason, transaction: "", network: BASE_SEPOLIA, payer: v.payer };
        try {
          const tx = base.transferWithAuthorization(p.payload.authorization as TransferAuthorization, p.payload.signature as string);
          return { success: true, transaction: tx, network: BASE_SEPOLIA, payer: v.payer, amount: req.amount };
        } catch (e) {
          return { success: false, errorReason: (e as Error).message, transaction: "", network: BASE_SEPOLIA, payer: v.payer };
        }
      },
      explorerTx: (h) => `https://sepolia.basescan.org/tx/${h}`,
    };
  }
}
