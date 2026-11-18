/**
 * Pay on delivery: hold, capture, void, on a Concordium Protocol-Level Lock (x402 `upto`, on chain).
 *
 * The agent pays with a lock instead of a transfer. Its payment payload is a signed, unsubmitted
 * lock-create transaction (scheme "signet-hold"); the merchant checks everything as for any payment, then
 * submits it, exactly as it submits a transfer. The lock holds the order total on the agent's account,
 * payable only to the merchant:
 *
 *   owner (agent)   : fund, send             send = capture, to the merchant only (the lock's one recipient)
 *   merchant        : release                release = hand back what it will not be paid for (to the agent)
 *   arbiter         : send, release          pays the merchant if the agent stalls, or voids on a ruling
 *   expiry          : deliverBy + appeal window; after it, anyone can cancel and the rest returns to the agent
 *   metadata        : the order hash
 *
 * Neither side can walk away: the agent cannot take the money back early (no release, no cancel), and
 * the merchant gets nothing until the agent captures what the merchant's own signed delivery note says it
 * delivered, or the arbiter rules. A short delivery needs no refund: the agent captures less. Spending is
 * counted when the lock is funded (core/spendproof.ts), so a hold uses the daily budget at once.
 */
import type { BondSpec, LockView } from "./bond.js";

export const HOLD_SCHEME = "signet-hold";

/** The hold terms a merchant asks for in its payment requirements (`extra.hold`). */
export interface HoldTerms {
  arbiter: string;
  /** Epoch milliseconds: the lock's earliest acceptable expiry. */
  until: number;
  orderHash: string;
}

export function holdSpec(h: { payer: string; merchant: string; arbiter: string; token: string; amount: bigint; until: number; orderHash: string }): BondSpec {
  return {
    token: h.token,
    recipients: [h.merchant],
    amount: h.amount,
    expiry: h.until,
    grants: [
      { account: h.payer, roles: ["fund", "send"] },
      { account: h.merchant, roles: ["release"] },
      { account: h.arbiter, roles: ["send", "release"] },
    ],
    metadata: { name: "Signet payment hold", signet: { order: h.orderHash, v: 1 } },
  };
}

/**
 * Merchant side (before submitting the hold) and anyone after: is this lock a real hold for this order?
 * Fail closed. `v` may be the spec of a signed, not yet submitted lock-create (owner = its sender).
 */
export function checkHold(
  v: Pick<LockView, "owner" | "token" | "recipients" | "amount" | "expiry" | "grants" | "metadata"> | undefined,
  expected: { payer: string; merchant: string; arbiter: string; token: string; amount: bigint; until: number; orderHash: string },
): string[] {
  if (!v) return ["hold_missing"];
  const issues: string[] = [];
  if (v.owner !== expected.payer) issues.push("hold_not_payers");
  if (v.token !== expected.token) issues.push("hold_wrong_token");
  if (v.recipients.length !== 1 || v.recipients[0] !== expected.merchant) issues.push("hold_wrong_recipient");
  if (v.amount !== expected.amount) issues.push("hold_wrong_amount");
  if (v.expiry < expected.until) issues.push("hold_expires_too_soon");
  if (v.metadata?.signet?.order !== expected.orderHash) issues.push("hold_other_order");
  const rolesOf = (a: string) => new Set(v.grants.filter((g) => g.account === a).flatMap((g) => g.roles));
  const payer = rolesOf(expected.payer);
  if (payer.has("release") || payer.has("cancel")) issues.push("hold_payer_can_void");
  if (!payer.has("send")) issues.push("hold_payer_cannot_capture");
  const arbiter = rolesOf(expected.arbiter);
  if (!arbiter.has("send")) issues.push("hold_arbiter_cannot_pay");
  const merchant = rolesOf(expected.merchant);
  if (merchant.has("send") || merchant.has("cancel") || merchant.has("fund")) issues.push("hold_merchant_can_take");
  if (v.grants.some((g) => ![expected.payer, expected.merchant, expected.arbiter].includes(g.account))) issues.push("hold_unknown_grantee");
  return issues;
}

/** What the agent captures: the price of what the merchant's signed note says was delivered. */
export function captureAmount(total: bigint, shortfall: bigint): bigint {
  return shortfall >= total ? 0n : total - shortfall;
}
