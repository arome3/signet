import { mandateHash, type Mandate } from "./mandate.js";

/**
 * Allowance account: the chain-side hard cap on testnet, until protocol-level locks ship.
 *
 * The agent's account holds only what it may spend today. The owner tops it up to the mandate's daily
 * limit, never more, so even an agent whose own checks are bypassed and whose merchant is careless cannot
 * pay more than its balance: the chain refuses the transfer. Each top-up carries a memo naming the
 * mandate, so the chain alone shows which mandate funded the agent.
 */
export const ALLOWANCE_MEMO_PREFIX = "signet-allowance:";

export interface AllowancePlan {
  balance: bigint;
  target: bigint;
  /** Amount the owner should send now (0 when none). */
  topUp: bigint;
  memo: string;
  reason: "top_up" | "at_or_above_target" | "mandate_not_in_force";
}

export function allowanceMemo(m: Mandate): string {
  return ALLOWANCE_MEMO_PREFIX + mandateHash(m);
}

/**
 * How much to send the agent so its balance reaches `target` (default: the daily limit). A target above
 * the daily limit is refused: the allowance must never let the agent outspend its mandate.
 */
export function planAllowance(m: Mandate, balance: bigint, opts: { target?: bigint; now?: Date } = {}): AllowancePlan {
  const now = opts.now ?? new Date();
  const daily = BigInt(m.dailyLimit);
  const target = opts.target ?? daily;
  if (target < 0n) throw new Error("allowance target must not be negative");
  if (target > daily) throw new Error(`allowance target ${target} exceeds the mandate's daily limit ${daily}`);
  const memo = allowanceMemo(m);
  const inForce = Date.parse(m.validUntil) > now.getTime() && (!m.validFrom || Date.parse(m.validFrom) <= now.getTime());
  if (!inForce) return { balance, target, topUp: 0n, memo, reason: "mandate_not_in_force" };
  if (balance >= target) return { balance, target, topUp: 0n, memo, reason: "at_or_above_target" };
  return { balance, target, topUp: target - balance, memo, reason: "top_up" };
}
