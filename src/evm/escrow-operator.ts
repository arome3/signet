import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { LockBook, LockView } from "../core/bond.js";
import { captureInstructionSigner, checkEscrowPayment, orderSalt, paymentInfoHash, signCaptureInstruction, type EscrowState, type PaymentInfo } from "../core/escrow.js";
import { sameAddress, type Eip712Domain, type EvmWalletReader } from "../core/evm.js";
import type { HoldTerms } from "../core/hold.js";

/** The escrow's operations as the operator (or the payer, for reclaim) submits them. Throws like a revert. */
export interface EscrowChain {
  readonly escrow: string;
  readonly chainId: bigint;
  authorize(sender: string, info: PaymentInfo, amount: bigint, collectorData: string): Promise<string>;
  capture(sender: string, info: PaymentInfo, amount: bigint): Promise<string>;
  void(sender: string, info: PaymentInfo): Promise<string>;
  reclaim(sender: string, info: PaymentInfo): Promise<string>;
  state(hash: string): Promise<EscrowState | undefined>;
}

/**
 * Signet's operator for the x402 auth-capture escrow, run by the arbiter the merchant's signed offer names
 * (core/escrow.ts explains why the merchant cannot be the operator). Its whole rulebook:
 *   - authorize only payloads that pass the scheme's checks with this operator, zero fees and the order's salt;
 *   - capture only what the payer itself signs for (the price of what arrived), then void the rest to the
 *     payer in the same request;
 *   - nothing else: no refunds from the operator's money, and after the capture deadline the payer reclaims.
 * The operator never needs the merchant's or the payer's key, and holds no funds of its own.
 */
export class SignetEscrowOperator {
  private readonly held = new Map<string, { info: PaymentInfo; terms: HoldTerms }>();

  constructor(
    /** The operator's own address (PaymentInfo.operator): the arbiter's EVM account. */
    readonly address: string,
    private readonly chain: EscrowChain,
    private readonly domain: Eip712Domain,
    /** Payers that are smart wallets (Safe): their owners may sign the capture instruction. */
    private readonly wallets?: EvmWalletReader,
  ) {}

  check(p: PaymentPayload, req: PaymentRequirements) {
    return checkEscrowPayment(this.domain, p, req, { expectedOperator: this.address });
  }

  /** Collect the full amount into the escrow (the scheme forbids collecting less). */
  async authorize(p: PaymentPayload, req: PaymentRequirements): Promise<{ tx: string; hash: string; payer: string }> {
    const c = this.check(p, req);
    if (!c.ok) throw new Error(c.reason);
    const tx = await this.chain.authorize(this.address, c.info, BigInt(req.amount), String(p.payload.signature));
    this.held.set(c.hash.toLowerCase(), { info: c.info, terms: (req.extra as { hold: HoldTerms }).hold });
    return { tx, hash: c.hash, payer: c.payer };
  }

  /** The PaymentInfo behind a hold this operator authorized (the payer needs it to reclaim). */
  info(hash: string): PaymentInfo | undefined {
    const h = this.held.get(hash.toLowerCase());
    return h && { ...h.info };
  }

  /**
   * Capture `amount` for the merchant on the payer's signed instruction, then void the rest to the payer.
   * Refuses an instruction not signed by the payer (or an owner of a payer wallet), an amount over what is
   * held, and anything after the capture deadline (the escrow itself refuses that too).
   */
  async capture(hash: string, amount: bigint, signature: string): Promise<{ captureTx?: string; voidTx?: string }> {
    const h = this.held.get(hash.toLowerCase());
    if (!h) throw new Error("unknown_hold");
    if (paymentInfoHash(h.info, this.chain.chainId, this.chain.escrow).toLowerCase() !== hash.toLowerCase()) throw new Error("hold_hash_mismatch");
    const signer = captureInstructionSigner(hash, amount, h.terms.orderHash, signature);
    const owners = signer && !sameAddress(signer, h.info.payer) ? await this.wallets?.owners(h.info.payer).catch(() => undefined) : undefined;
    if (!signer || !(sameAddress(signer, h.info.payer) || owners?.some((o) => sameAddress(o, signer)))) throw new Error("capture_not_signed_by_payer");
    const st = await this.chain.state(hash);
    if (!st?.hasCollectedPayment) throw new Error("hold_not_collected");
    if (amount < 0n || amount > st.capturableAmount) throw new Error("capture_exceeds_hold");
    const captureTx = amount > 0n ? await this.chain.capture(this.address, h.info, amount) : undefined;
    const left = (await this.chain.state(hash))?.capturableAmount ?? 0n;
    const voidTx = left > 0n ? await this.chain.void(this.address, h.info) : undefined;
    return { ...(captureTx ? { captureTx } : {}), ...(voidTx ? { voidTx } : {}) };
  }
}

/**
 * The merchant's view of an EVM hold as a lock (core/bond.ts LockBook): what is still held, and what it has
 * been paid. Only the operator voids, and Signet's operator voids the rest as it captures, so `release`
 * has nothing to do here and refuses.
 */
export function escrowHolds(chain: Pick<EscrowChain, "state">): LockBook {
  const refuse = async (): Promise<never> => {
    throw new Error("escrow_lifecycle_is_the_operators");
  };
  return {
    create: refuse,
    send: refuse,
    release: refuse,
    cancel: refuse,
    async info(lockId) {
      const st = await chain.state(lockId);
      if (!st?.hasCollectedPayment) return undefined;
      return { id: lockId, owner: "", token: "", recipients: [], amount: st.capturableAmount, expiry: 0, grants: [], metadata: { name: "x402 auth-capture escrow", signet: { order: "", v: 1 } } } as LockView;
    },
    async captured(lockId) {
      const st = await chain.state(lockId);
      return st?.hasCollectedPayment ? st.refundableAmount : undefined;
    },
  };
}

/**
 * The agent's side: before capturing, check the hold is exactly what it paid into (re-deriving the payment
 * hash from the operator's PaymentInfo, so nothing the operator says is taken on trust), then sign the
 * capture instruction for the price of what arrived. The operator captures that and voids the rest.
 */
export class EscrowPayer {
  constructor(
    /** The payer address (an EOA, or a Safe) and the key that signs for it. */
    private readonly payer: { address: string; privateKeyHex: string },
    private readonly operator: Pick<SignetEscrowOperator, "info" | "capture">,
    private readonly chain: Pick<EscrowChain, "state" | "chainId" | "escrow">,
  ) {}

  async check(hash: string, e: { payTo: string; token: string; amount: bigint; operator?: string; orderHash: string; until: number }): Promise<string[]> {
    try {
      const info = this.operator.info(hash);
      if (!info || paymentInfoHash(info, this.chain.chainId, this.chain.escrow).toLowerCase() !== hash.toLowerCase()) return ["hold_missing"];
      const issues: string[] = [];
      if (!sameAddress(info.payer, this.payer.address)) issues.push("hold_not_payers");
      if (!sameAddress(info.receiver, e.payTo)) issues.push("hold_wrong_recipient");
      if (!sameAddress(info.token, e.token)) issues.push("hold_wrong_token");
      if (!e.operator || !sameAddress(info.operator, e.operator)) issues.push("hold_operator_not_promised");
      if (info.salt.toLowerCase() !== orderSalt(e.orderHash).toLowerCase()) issues.push("hold_other_order");
      if (info.authorizationExpiry < Math.floor(e.until / 1000)) issues.push("hold_expires_too_soon");
      if (Number(info.maxFeeBps) !== 0) issues.push("hold_has_fees");
      const st = await this.chain.state(hash);
      if (!st?.hasCollectedPayment) issues.push("hold_missing");
      else if (st.capturableAmount !== e.amount) issues.push("hold_wrong_amount");
      return issues;
    } catch {
      return ["hold_unverifiable"];
    }
  }

  capture(hash: string, amount: bigint, orderHash: string): Promise<{ captureTx?: string; voidTx?: string }> {
    return this.operator.capture(hash, amount, signCaptureInstruction(hash, amount, orderHash, this.payer.privateKeyHex));
  }
}
