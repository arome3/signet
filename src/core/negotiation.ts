/**
 * Negotiation: at most three signed rounds between an agent and a merchant, in code, not in the model.
 *
 * Agents in open marketplaces tend to take the first offer (Magentic Marketplace, arXiv 2510.25779), and a
 * price argued in free text is a prompt-injection surface. Here the agent's strategy is deterministic and
 * every move is signed: the agent signs each counter (bound to the quote's order hash and session, and to
 * the round), the merchant answers with an ask or a new signed offer, and an agreed price becomes an
 * explicit `discount` on an ordinary order (listed prices unchanged, so every check still applies; the
 * discount is in the order hash, the memo and the receipt). The agent never pays more than the first offer.
 *
 *   merchant: accept any counter at or above its floor (a share of the listed total); otherwise ask halfway
 *             between its last ask and the counter (never below the floor); in the last round it makes that
 *             ask a final signed offer
 *   agent:    open at a share of the offer, then concede halfway towards each ask; accept an ask it reaches
 */
import { signAs, type AccountSignature } from "./signing.js";
import type { AccountProver } from "./types.js";

export const MAX_ROUNDS = 3;
export const BPS = 10_000n;

export interface Counter {
  v: 1;
  orderId: string;
  orderHash: string;
  session: string;
  /** The total the agent proposes, atomic units. */
  total: string;
  round: number;
}

export interface SignedCounter {
  counter: Counter;
  signature: AccountSignature;
  /** Fresh nonce for the merchant's proof on the new offer, if one comes back. */
  nonce: string;
}

export async function signCounter(c: Counter, prover: AccountProver, nonce: string): Promise<SignedCounter> {
  return { counter: c, signature: await signAs(prover, "signet-counter", c), nonce };
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The merchant's answer to a counter in `round`, given the listed total, its floor and its current ask. */
export function merchantAnswer(m: { list: bigint; floorBps: bigint; ask: bigint; counter: bigint; round: number; maxRounds?: number }):
  | { kind: "accept"; price: bigint }
  | { kind: "ask"; ask: bigint }
  | { kind: "final"; price: bigint } {
  const floor = ceilDiv(m.list * m.floorBps, BPS);
  if (m.counter >= floor) return { kind: "accept", price: m.counter < m.ask ? m.counter : m.ask };
  const mid = ceilDiv(m.counter + m.ask, 2n);
  const ask = mid > floor ? mid : floor;
  return m.round >= (m.maxRounds ?? MAX_ROUNDS) ? { kind: "final", price: ask } : { kind: "ask", ask };
}

/** The agent's counter for `round`: open at openingBps of the offer, then concede halfway to the last ask. */
export function agentCounter(a: { offer: bigint; openingBps: bigint; round: number; lastCounter?: bigint; ask?: bigint }): bigint {
  if (a.round <= 1 || a.lastCounter === undefined || a.ask === undefined) return (a.offer * a.openingBps) / BPS;
  const next = ceilDiv(a.lastCounter + a.ask, 2n);
  return next > a.ask ? a.ask : next;
}
