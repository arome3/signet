import type { SettleResponse, VerifyResponse } from "@x402/core/types";
import { randomHex } from "../core/canonical.js";
import {
  authorizationSigner,
  BASE_SEPOLIA,
  checkEvmPayment,
  createEvmPayment,
  evmRequirements,
  sameAddress,
  USDC_BASE_SEPOLIA,
  type Eip712Domain,
  type EvmSpendReader,
  type EvmWalletReader,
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

  /** Smart wallets (a 1-of-n Safe): owners by wallet address. */
  private readonly wallets = new Map<string, string[]>();
  createWallet(owners: string[]): string {
    const w = "0x" + randomHex(20);
    this.wallets.set(this.key(w), owners);
    return w;
  }
  walletReader(): EvmWalletReader {
    return { owners: async (w) => this.wallets.get(this.key(w)) };
  }
  /** EOA signature, or ERC-1271 as a 1-of-n Safe answers it: signed by one of the wallet's owners. */
  private signedBy(a: TransferAuthorization, signature: string): boolean {
    let signer: string | undefined;
    try {
      signer = authorizationSigner(a, this.domain, signature);
    } catch {
      return false;
    }
    if (sameAddress(signer, a.from)) return true;
    return !!this.wallets.get(this.key(a.from))?.some((o) => sameAddress(o, signer!));
  }

  /** transferWithAuthorization, as the USDC contract runs it. Throws like a reverted transaction. */
  transferWithAuthorization(a: TransferAuthorization, signature: string): string {
    if (!this.signedBy(a, signature)) throw new Error("invalid_signature");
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
      async requirements(i) {
        return evmRequirements(base.domain, BASE_SEPOLIA, i);
      },
      async createPayment(req) {
        if (!signerKeyHex || !signerAddress) throw new Error("rail has no signer");
        return createEvmPayment(base.domain, req, { privateKeyHex: signerKeyHex, address: signerAddress }, () => randomHex(32));
      },
      async verify(p, req): Promise<VerifyResponse> {
        const a = p.payload.authorization as TransferAuthorization;
        let c = checkEvmPayment(base.domain, p, req);
        if (!c.ok && c.reason === "bad_authorization_signature" && a && base.signedBy(a, String(p.payload.signature))) c = checkEvmPayment(base.domain, p, req, { contractSignatureVerified: true });
        if (!c.ok) return { isValid: false, invalidReason: c.reason, payer: c.payer };
        if (base.balance(a.from) < BigInt(a.value)) return { isValid: false, invalidReason: "insufficient_funds", payer: a.from };
        return { isValid: true, payer: c.payer };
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
