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
import {
  AUTH_CAPTURE_ESCROW,
  EIP3009_TOKEN_COLLECTOR,
  escrowRequirements,
  createEscrowPayment,
  paymentInfoHash,
  receiveAuthorizationSigner,
  signatureNonce,
  type EscrowState,
  type PaymentInfo,
  type ReceiveAuthorization,
} from "../core/escrow.js";
import type { EscrowChain, SignetEscrowOperator } from "../evm/escrow-operator.js";
import { HOLD_SCHEME } from "../core/hold.js";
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
    const l = this.logs.filter((x) => x.txHash === txHash);
    return l.length ? l.map((x) => ({ from: x.from, to: x.to, asset: this.usdc, amount: x.value.toString(), authNonce: x.nonce })) : undefined;
  }

  // ---- AuthCaptureEscrow (base/commerce-payments v1.1), as the contract runs it --------------------------
  /** Escrowed funds sit in the operator's token store; one address stands for all stores here. */
  readonly escrowStore = "0x" + "e5".repeat(20);
  private readonly payments = new Map<string, { info: PaymentInfo; state: EscrowState }>();
  /** Escrow transactions: what each did, for receipts (authorize funds a hold). */
  readonly escrowTxs = new Map<string, { op: "authorize" | "capture" | "void" | "reclaim"; hash: string; amount: bigint }>();
  private chainNow = () => Math.floor(Date.now() / 1000);
  /** Test hook: the escrow's block time (seconds). */
  setChainTime(f: () => number) {
    this.chainNow = f;
  }
  private move(txHash: string, from: string, to: string, v: bigint, nonce = "0x" + "00".repeat(32)) {
    if (this.balance(from) < v) throw new Error("transfer_amount_exceeds_balance");
    this.balances.set(this.key(from), this.balance(from) - v);
    this.mint(to, v);
    this.logs.push({ txHash, from, to, value: v, nonce, time: Date.now() });
  }
  private paymentOf(info: PaymentInfo) {
    return this.payments.get(paymentInfoHash(info, this.domain.chainId).toLowerCase());
  }

  /** The escrow's chain interface (onlySender checks, expiries, capturable/refundable amounts). */
  escrow(): EscrowChain {
    const base = this;
    const tx = () => "0x" + randomHex(32);
    return {
      escrow: AUTH_CAPTURE_ESCROW,
      chainId: base.domain.chainId,
      async authorize(sender, info, amount, collectorData) {
        if (!sameAddress(sender, info.operator)) throw new Error("InvalidSender");
        if (amount <= 0n || amount > BigInt(info.maxAmount)) throw new Error("ExceedsMaxAmount");
        const now = base.chainNow();
        if (now >= info.preApprovalExpiry) throw new Error("AfterPreApprovalExpiry");
        if (info.preApprovalExpiry > info.authorizationExpiry || info.authorizationExpiry > info.refundExpiry) throw new Error("InvalidExpiries");
        if (info.maxFeeBps > 10_000 || info.minFeeBps > info.maxFeeBps) throw new Error("InvalidFeeBpsRange");
        const hash = paymentInfoHash(info, base.domain.chainId).toLowerCase();
        if (base.payments.get(hash)?.state.hasCollectedPayment) throw new Error("PaymentAlreadyCollected");
        // ERC3009PaymentCollector: token.receiveWithAuthorization(payer, collector, amount, 0, preApprovalExpiry, payer-agnostic nonce, sig).
        const a: ReceiveAuthorization = { from: info.payer, to: EIP3009_TOKEN_COLLECTOR, value: amount.toString(), validAfter: "0", validBefore: String(info.preApprovalExpiry), nonce: signatureNonce(info, base.domain.chainId) };
        if (!base.signedReceive(a, collectorData)) throw new Error("invalid_signature");
        const n = base.key(a.from) + ":" + a.nonce.toLowerCase();
        if (base.usedNonces.has(n)) throw new Error("authorization_used");
        const h = tx();
        base.move(h, info.payer, base.escrowStore, amount, a.nonce);
        base.usedNonces.add(n);
        base.payments.set(hash, { info: { ...info }, state: { hasCollectedPayment: true, capturableAmount: amount, refundableAmount: 0n } });
        base.escrowTxs.set(h, { op: "authorize", hash, amount });
        return h;
      },
      async capture(sender, info, amount) {
        if (!sameAddress(sender, info.operator)) throw new Error("InvalidSender");
        if (amount <= 0n) throw new Error("ZeroAmount");
        if (base.chainNow() >= info.authorizationExpiry) throw new Error("AfterAuthorizationExpiry");
        const p = base.paymentOf(info);
        if (!p || p.state.capturableAmount < amount) throw new Error("InsufficientAuthorization");
        p.state.capturableAmount -= amount;
        p.state.refundableAmount += amount;
        const h = tx();
        base.move(h, base.escrowStore, info.receiver, amount);
        base.escrowTxs.set(h, { op: "capture", hash: paymentInfoHash(info, base.domain.chainId).toLowerCase(), amount });
        return h;
      },
      async void(sender, info) {
        if (!sameAddress(sender, info.operator)) throw new Error("InvalidSender");
        const p = base.paymentOf(info);
        const amount = p?.state.capturableAmount ?? 0n;
        if (!p || amount === 0n) throw new Error("ZeroAuthorization");
        p.state.capturableAmount = 0n;
        const h = tx();
        base.move(h, base.escrowStore, info.payer, amount);
        base.escrowTxs.set(h, { op: "void", hash: paymentInfoHash(info, base.domain.chainId).toLowerCase(), amount });
        return h;
      },
      async reclaim(sender, info) {
        if (!sameAddress(sender, info.payer)) throw new Error("InvalidSender");
        if (base.chainNow() < info.authorizationExpiry) throw new Error("BeforeAuthorizationExpiry");
        const p = base.paymentOf(info);
        const amount = p?.state.capturableAmount ?? 0n;
        if (!p || amount === 0n) throw new Error("ZeroAuthorization");
        p.state.capturableAmount = 0n;
        const h = tx();
        base.move(h, base.escrowStore, info.payer, amount);
        base.escrowTxs.set(h, { op: "reclaim", hash: paymentInfoHash(info, base.domain.chainId).toLowerCase(), amount });
        return h;
      },
      async state(hash) {
        const p = base.payments.get(hash.toLowerCase());
        return p && { ...p.state };
      },
    };
  }

  /** ReceiveWithAuthorization signed by `from`, or by an owner of `from` (1-of-n Safe, ERC-1271). */
  private signedReceive(a: ReceiveAuthorization, signature: string): boolean {
    const signer = receiveAuthorizationSigner(a, this.domain, signature);
    if (!signer) return false;
    if (sameAddress(signer, a.from)) return true;
    return !!this.wallets.get(this.key(a.from))?.some((o) => sameAddress(o, signer));
  }

  /** The hold an escrow authorize funded (receipts check it like a Concordium lock); `order` is the order's salt. */
  lockFunding(txHash: string) {
    const t = this.escrowTxs.get(txHash);
    const p = t?.op === "authorize" ? this.payments.get(t.hash) : undefined;
    if (!t || !p) return undefined;
    return { lockId: t.hash, owner: p.info.payer, token: p.info.token, recipients: [p.info.receiver], amount: t.amount.toString(), order: p.info.salt, operator: p.info.operator };
  }

  /**
   * x402 auth-capture on EVM with Signet's operator: the merchant's facilitator hands the payer's
   * authorization to the arbiter's operator, which checks it and submits authorize itself.
   */
  escrowRail(operator: SignetEscrowOperator, signerKeyHex?: string, signerAddress?: string): PaymentRail {
    const base = this;
    const exact = this.rail(signerKeyHex, signerAddress);
    return {
      network: BASE_SEPOLIA,
      async requirements(i) {
        if (!i.hold) return exact.requirements(i);
        if (!sameAddress(i.asset, base.usdc)) throw new Error(`asset ${i.asset} is not USDC`);
        return escrowRequirements(base.domain, BASE_SEPOLIA, { payTo: i.payTo, amount: i.amount, maxTimeoutSeconds: i.maxTimeoutSeconds, memo: i.memo, terms: { ...i.hold, operator: operator.address } });
      },
      async createPayment(req) {
        if (req.scheme !== HOLD_SCHEME) return exact.createPayment(req);
        if (!signerKeyHex || !signerAddress) throw new Error("rail has no signer");
        return createEscrowPayment(base.domain, req, { privateKeyHex: signerKeyHex, address: signerAddress });
      },
      async verify(p, req): Promise<VerifyResponse> {
        if (req.scheme !== HOLD_SCHEME) return exact.verify(p, req);
        const c = operator.check(p, req);
        if (!c.ok) return { isValid: false, invalidReason: c.reason, payer: c.payer };
        if (base.balance(c.payer) < BigInt(req.amount)) return { isValid: false, invalidReason: "insufficient_funds", payer: c.payer };
        return { isValid: true, payer: c.payer };
      },
      async settle(p, req): Promise<SettleResponse> {
        if (req.scheme !== HOLD_SCHEME) return exact.settle(p, req);
        try {
          const r = await operator.authorize(p, req);
          return { success: true, transaction: r.tx, network: BASE_SEPOLIA, payer: r.payer, amount: req.amount, extensions: { [HOLD_SCHEME]: { lockId: r.hash } } };
        } catch (e) {
          return { success: false, errorReason: (e as Error).message, transaction: "", network: BASE_SEPOLIA, payer: (p.payload?.authorization as { from?: string } | undefined)?.from };
        }
      },
      payerNonce: exact.payerNonce,
      explorerTx: exact.explorerTx,
    };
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
