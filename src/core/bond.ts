/**
 * The merchant's refund bond: clearing that a merchant cannot walk away from.
 *
 * Today a refund ordered by the arbiter is paid by the merchant, so a merchant that goes silent or refuses
 * still leaves the buyer unpaid. With a bond, right after each sale the merchant locks the refundable amount
 * in a Protocol-Level Lock (devnet; PLT-only) whose only recipient is the buyer's account:
 *
 *   owner (merchant) : fund                 (no send, release or cancel: it cannot take the bond back early)
 *   arbiter          : send, release        (send = the refund the arbiter ordered, to the buyer only;
 *                                            release = back to the merchant when it rules for the merchant)
 *   expiry           : the end of the appeal window; after it, anyone can cancel and the rest returns to
 *                      the merchant (Concordium locks always unwind after expiry)
 *   metadata         : the order hash, so the bond is tied to one order
 *
 * Buyers check the bond with every order they pay; the trust card can show "refunds bonded".
 */

export type LockRole = "fund" | "send" | "release" | "cancel";

/** A lock as read from chain. */
export interface LockView {
  id: string;
  owner: string;
  token: string;
  recipients: string[];
  /** What is still locked, atomic units. */
  amount: bigint;
  /** Epoch milliseconds. */
  expiry: number;
  grants: { account: string; roles: LockRole[] }[];
  metadata?: { name?: string; signet?: { order?: string; v?: number } };
}

/** What creates and moves locks (the mock chain offline; the devnet tool with the alpha SDK live). */
export interface LockBook {
  create(owner: string, spec: BondSpec): Promise<{ lockId: string; tx: string }>;
  send(lockId: string, sender: string, to: string, amount: bigint, memo?: string): Promise<string>;
  release(lockId: string, sender: string, amount: bigint): Promise<string>;
  cancel(lockId: string, sender: string): Promise<string>;
  info(lockId: string): Promise<LockView | undefined>;
  /** What the merchant has been paid from the hold so far, where the lock records it (the EVM escrow does). */
  captured?(lockId: string): Promise<bigint | undefined>;
}

export interface BondSpec {
  token: string;
  recipients: string[];
  amount: bigint;
  expiry: number;
  grants: { account: string; roles: LockRole[] }[];
  metadata: { name: string; signet: { order: string; v: 1 } };
}

export function bondSpec(b: { merchant: string; payer: string; arbiter: string; token: string; amount: bigint; until: Date; orderHash: string }): BondSpec {
  return {
    token: b.token,
    recipients: [b.payer],
    amount: b.amount,
    expiry: b.until.getTime(),
    grants: [
      { account: b.merchant, roles: ["fund"] },
      { account: b.arbiter, roles: ["send", "release"] },
    ],
    metadata: { name: "Signet refund bond", signet: { order: b.orderHash, v: 1 } },
  };
}

/** Buyer side: is this lock really a bond for my order? Fail closed. */
export function checkBond(
  v: LockView | undefined,
  expected: { merchant: string; payer: string; arbiter: string; token: string; amount: bigint; until: Date; orderHash: string },
): string[] {
  if (!v) return ["bond_missing"];
  const issues: string[] = [];
  if (v.owner !== expected.merchant) issues.push("bond_not_merchants");
  if (v.token !== expected.token) issues.push("bond_wrong_token");
  if (v.recipients.length !== 1 || v.recipients[0] !== expected.payer) issues.push("bond_wrong_recipient");
  if (v.amount < expected.amount) issues.push("bond_too_small");
  if (v.expiry < expected.until.getTime()) issues.push("bond_expires_too_soon");
  if (v.metadata?.signet?.order !== expected.orderHash) issues.push("bond_other_order");
  const rolesOf = (a: string) => new Set(v.grants.filter((g) => g.account === a).flatMap((g) => g.roles));
  const arbiter = rolesOf(expected.arbiter);
  if (!arbiter.has("send")) issues.push("bond_arbiter_cannot_pay");
  const merchant = rolesOf(expected.merchant);
  if (merchant.has("send") || merchant.has("release") || merchant.has("cancel")) issues.push("bond_merchant_can_withdraw");
  if (v.grants.some((g) => g.account !== expected.merchant && g.account !== expected.arbiter)) issues.push("bond_unknown_grantee");
  return issues;
}
