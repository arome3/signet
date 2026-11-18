/**
 * The shared budget counter: the chain is the counter.
 *
 * AP2 says a budget check needs "the total amount spent using this Payment Mandate" but leaves open who
 * keeps that total; today each merchant only knows what was paid to itself. Signet removes the question:
 * any merchant can compute the agent's spending alone, from chain, with a proof the agent cannot shorten.
 *
 * At signing, the mandate records `spendFrom`: the agent account's next nonce and the last finalized
 * block height at that moment (all of the account's transactions final). Every transaction an account
 * sends uses the next nonce, so the transactions it sent in blocks after that height are exactly
 * `nextNonce(now) - spendFrom.nonce` many. With each payment the agent lists their hashes; the merchant
 * requires that many distinct, finalized transactions, each sent by the agent account in a block after
 * that height. Hiding one would leave the count short; padding with an older one fails the height check.
 * It then sums the agent's outgoing transfers of the mandate's asset from chain, per UTC day.
 */
import { parseDelegationAnchor, type AnchorSeen } from "./delegation.js";

export interface SpendProof {
  v: 1;
  account: string;
  /** Hashes of every transaction the account sent since `spendFrom`, oldest first. */
  txs: string[];
}

export interface SpendFrom {
  /** The account's next nonce when the mandate was signed (decimal). */
  nonce: string;
  /** Last finalized block height at that moment (decimal). */
  height: string;
}

/** Finalized view of one transaction, from chain. */
export interface AccountTxView {
  sender: string;
  blockHeight: bigint;
  /** Block slot time, ms since the epoch. */
  blockTime: number;
  transfers: { from: string; to: string; asset: string; amount: string; /** Paid out of a lock: already counted when the lock was funded. */ viaLock?: string }[];
  /** Locks this transaction created and funded (pay on delivery): spending at funding time. */
  lockFunded?: { asset: string; amount: string }[];
  /** Hex of the data a RegisterData transaction registered (delegation anchors are read from it). */
  registered?: string;
}

export interface SpendChainReader {
  /** The account's next nonce; must throw (or be undefined) unless all its transactions are finalized. */
  nextNonce(account: string): Promise<bigint | undefined>;
  /** Undefined when the transaction is unknown or not finalized. */
  accountTx(txHash: string): Promise<AccountTxView | undefined>;
}

/** A mandate may last months; past this many transactions the owner renews it (fail closed, not slow). */
export const MAX_SPEND_PROOF_TXS = 500;

export interface SpendTotals {
  issues: string[];
  /** Spent in `asset` on the UTC day of `now`, by transactions in the proof. */
  spentToday?: bigint;
  /** Spent in `asset` since the mandate started. */
  spentTotal?: bigint;
  /** Outgoing payments in `asset` in blocks of the last hour before `now` (the velocity limit's count). */
  paymentsLastHour?: number;
  /** Outgoing payments in `asset` of the last 24 hours, amount and block time (split-purchase detection). */
  recent?: { amount: bigint; time: number }[];
  /** Delegations this account anchored (core/delegation.ts), in chain order, with its own spending that day before each. */
  anchors?: AnchorSeen[];
}

export async function checkSpendProof(
  proof: unknown,
  expected: { account: string; from: SpendFrom; asset: string; now?: Date; /** Not spending: transfers to these accounts (a delegation chain funding its own sub-agents). */ internal?: string[] },
  reader: SpendChainReader,
): Promise<SpendTotals> {
  const p = proof as Partial<SpendProof> | undefined;
  if (!p || p.v !== 1 || !Array.isArray(p.txs) || p.txs.some((h) => typeof h !== "string" || !/^[0-9a-f]{64}$/i.test(h))) return { issues: ["spend_proof_malformed"] };
  if (p.account !== expected.account) return { issues: ["spend_proof_wrong_account"] };
  if (p.txs.length > MAX_SPEND_PROOF_TXS) return { issues: ["spend_proof_too_long"] };
  if (new Set(p.txs.map((h) => h.toLowerCase())).size !== p.txs.length) return { issues: ["spend_proof_duplicate_tx"] };
  try {
    const next = await reader.nextNonce(expected.account);
    if (next === undefined) return { issues: ["spend_proof_unverifiable"] };
    const sent = next - BigInt(expected.from.nonce);
    if (sent < 0n) return { issues: ["spend_proof_unverifiable"] };
    if (BigInt(p.txs.length) !== sent) return { issues: ["spend_proof_incomplete"] };
    const from = BigInt(expected.from.height);
    const day = (expected.now ?? new Date()).toISOString().slice(0, 10);
    let today = 0n;
    let total = 0n;
    let lastHour = 0;
    const recent: { amount: bigint; time: number }[] = [];
    const anchors: AnchorSeen[] = [];
    const spentOnDay = new Map<string, bigint>();
    const views: { tx: AccountTxView }[] = [];
    const dayAgo = (expected.now ?? new Date()).getTime() - 86_400_000;
    const hourAgo = (expected.now ?? new Date()).getTime() - 3_600_000;
    for (const h of p.txs) {
      const tx = await reader.accountTx(h);
      if (!tx) return { issues: ["spend_proof_unverifiable"] };
      if (tx.sender !== expected.account || tx.blockHeight <= from) return { issues: ["spend_proof_foreign_tx"] };
      views.push({ tx });
    }
    // Chain order (an account's transactions finalize in nonce order), so each delegation anchor sees the
    // account's spending before it.
    views.sort((a, b) => (a.tx.blockHeight < b.tx.blockHeight ? -1 : a.tx.blockHeight > b.tx.blockHeight ? 1 : 0));
    for (const { tx } of views) {
      const day0 = new Date(tx.blockTime).toISOString().slice(0, 10);
      const anchor = tx.registered ? parseDelegationAnchor(Buffer.from(tx.registered, "hex")) : undefined;
      if (anchor) anchors.push({ anchor, time: tx.blockTime, spentThatDayBefore: spentOnDay.get(day0) ?? 0n });
      const outgoing = [
        ...tx.transfers.filter((t) => t.from === expected.account && !t.viaLock && !expected.internal?.includes(t.to)),
        // Funding a lock commits the money (only the merchant can be paid from it): counted now, not at capture.
        ...(tx.lockFunded ?? []),
      ];
      for (const t of outgoing) {
        if (t.asset !== expected.asset) continue;
        const a = BigInt(t.amount);
        spentOnDay.set(day0, (spentOnDay.get(day0) ?? 0n) + a);
        total += a;
        if (new Date(tx.blockTime).toISOString().slice(0, 10) === day) today += a;
        if (tx.blockTime > hourAgo) lastHour++;
        if (tx.blockTime > dayAgo) recent.push({ amount: a, time: tx.blockTime });
      }
    }
    return { issues: [], spentToday: today, spentTotal: total, paymentsLastHour: lastHour, recent, anchors };
  } catch {
    return { issues: ["spend_proof_unverifiable"] };
  }
}
