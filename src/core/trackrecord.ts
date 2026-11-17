/**
 * A merchant's track record: how its orders cleared, computed from its own hash-chained ledger, signed by
 * the merchant and pinned to its latest witnessed log checkpoint (C2SP). Pinning means the record cannot
 * be quietly rewritten later: the counts refer to a log size and root the witness cosigned, and an auditor
 * (an arbiter, a court) can recount them from the log entries. Agents read it before buying and show it on
 * the merchant's trust card; reputation from evidence, not from reviews.
 *
 * No personal data: counts only, no buyers, no amounts per order.
 */
import type { LedgerEntry } from "./ledger.js";
import { signAs, verifySigned, type AccountSignature } from "./signing.js";
import type { AccountProver, AccountVerifier } from "./types.js";

export interface TrackRecord {
  v: 1;
  merchant: string;
  /** First ledger entry's time. */
  since?: string;
  generatedAt: string;
  /** The witnessed checkpoint the counts are taken at (size = ledger entries counted). */
  pinnedTo?: { size: number; rootHash: string; witnessed: boolean };
  ordersPaid: number;
  /** Orders with a complaint (a short or wrong delivery the owner approved complaining about). */
  complaints: number;
  /** Refunds the merchant paid on its own signed delivery note. */
  refundedByMerchant: number;
  /** Complaints the merchant contested instead of refunding on its own note (they go to the arbiter). */
  disputes: number;
  /** Disputes the arbiter decided for the buyer (refund ordered) and for the merchant. */
  arbiterForBuyer: number;
  arbiterForMerchant: number;
}

export interface SignedTrackRecord {
  record: TrackRecord;
  signature: AccountSignature;
}

/** Counts from the merchant's ledger entries (the first `size` entries when pinned). */
export function computeTrackRecord(entries: readonly LedgerEntry[], merchant: string, pinnedTo?: TrackRecord["pinnedTo"]): TrackRecord {
  const counted = pinnedTo ? entries.slice(0, pinnedTo.size) : entries;
  // Every complaint arrives as "disputed"; the merchant then refunds on its own note, or contests it and
  // the arbiter rules. Disputes = complaints the merchant did not refund itself.
  const complained = new Set<string>();
  const selfRefunded = new Set<string>();
  const r: TrackRecord = { v: 1, merchant, since: counted[0]?.ts, generatedAt: new Date().toISOString(), pinnedTo, ordersPaid: 0, complaints: 0, refundedByMerchant: 0, disputes: 0, arbiterForBuyer: 0, arbiterForMerchant: 0 };
  for (const e of counted) {
    if (e.actor !== merchant) continue;
    if (e.type === "payment_settled" && e.data.direction === "in") r.ordersPaid++;
    if (e.type !== "clearing" || !e.orderId) continue;
    const state = e.data.state;
    if (state === "disputed" || state === "refunded") complained.add(e.orderId);
    if (state === "refunded" && e.data.by === "arbiter") r.arbiterForBuyer++;
    else if (state === "refunded") selfRefunded.add(e.orderId);
    if (state === "rejected" && e.data.by === "arbiter") r.arbiterForMerchant++;
  }
  r.complaints = complained.size;
  r.refundedByMerchant = selfRefunded.size;
  r.disputes = [...complained].filter((o) => !selfRefunded.has(o)).length;
  return r;
}

export async function signTrackRecord(record: TrackRecord, prover: AccountProver): Promise<SignedTrackRecord> {
  return { record, signature: await signAs(prover, "signet-track-record", record) };
}

/**
 * Agent side: the record is the merchant's (signed by its badge owner or agentWallet) and, when the agent
 * has seen the merchant's witnessed log, pinned to a checkpoint consistent with it. Fail closed.
 */
export async function checkTrackRecord(
  t: unknown,
  expected: { merchant: string; accounts: (string | undefined)[]; seenLog?: { size: number; rootHash: string } },
  verifier: AccountVerifier,
): Promise<{ issues: string[]; record?: TrackRecord }> {
  const s = t as Partial<SignedTrackRecord> | undefined;
  const r = s?.record;
  if (!r || r.v !== 1 || typeof r.ordersPaid !== "number") return { issues: ["track_record_malformed"] };
  if (r.merchant !== expected.merchant) return { issues: ["track_record_wrong_merchant"] };
  if (!(await verifySigned(verifier, s!.signature, "signet-track-record", r, expected.accounts))) return { issues: ["track_record_bad_signature"] };
  const issues: string[] = [];
  if (!r.pinnedTo) issues.push("track_record_not_pinned");
  else if (expected.seenLog && r.pinnedTo.size === expected.seenLog.size && r.pinnedTo.rootHash !== expected.seenLog.rootHash) issues.push("track_record_log_mismatch");
  else if (expected.seenLog && r.pinnedTo.size > expected.seenLog.size) issues.push("track_record_ahead_of_log");
  return { issues, record: r };
}
