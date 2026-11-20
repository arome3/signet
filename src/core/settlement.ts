import type { PaymentRequirements, SettleResponse } from "@x402/core/types";

/**
 * A settlement whose outcome is unknown is never "not paid".
 *
 * The facilitator submits the payment and then waits for finality. If that wait fails (a node answering
 * 502, a timeout), the transaction may still finalize, and on 20 Nov 2026 one did: 4.30 EUDemo moved while
 * the merchant was told settlement failed, so no receipt was issued. Here the rail asks the chain itself,
 * a few times, before deciding:
 *   - finalized with exactly the transfer asked for (payee, token, amount, order memo): paid;
 *   - finalized without it (rejected, or another transfer): not paid;
 *   - still unknown: `settlement_unknown:<txHash>`. The merchant keeps the order open with the hash and the
 *     agent counts the transaction, until the chain decides (reconcile).
 */
export type TxLookup = (txHash: string) => Promise<{ finalized: false } | { finalized: true; transfers: { from: string; to: string; asset: string; amount: string; memo?: string }[] }>;

export const SETTLEMENT_UNKNOWN = "settlement_unknown";
export const isSettlementUnknown = (reason: string | undefined) => !!reason && reason.startsWith(`${SETTLEMENT_UNKNOWN}:`);

/** Does a finalized transaction carry exactly the transfer these requirements asked for? */
export function transferMatches(t: { to: string; asset: string; amount: string; memo?: string }[], req: PaymentRequirements): boolean {
  const memo = typeof req.extra?.memo === "string" ? req.extra.memo : undefined;
  return t.some((x) => x.to === req.payTo && x.asset === req.asset && x.amount === req.amount && (memo === undefined || x.memo === memo));
}

/**
 * A check that failed only because the node did not answer (a 5xx from its proxy, a reset or timeout), in
 * the facilitator's re-verification before anything is submitted. Found live on 20 Nov 2026: a 502 there
 * refused a payment that was fine. Nothing reached the chain (no transaction hash), so asking again is
 * safe, and the payer's signed nonce means the same transfer can land at most once anyway.
 * A failure during or after submission is never retried here: its outcome is for confirmSettlement.
 */
const TRANSIENT = /HTTP status code 5\d\d|ECONNRESET|ETIMEDOUT|ECONNREFUSED|UNAVAILABLE|DEADLINE_EXCEEDED|socket hang up/i;
export const isTransientCheckFailure = (reason: string | undefined) => !!reason && reason.startsWith("signature_verification_failed:") && TRANSIENT.test(reason);

export async function retryTransient<T>(
  call: () => Promise<T>,
  transient: (r: T) => boolean,
  o: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number, r: T) => void } = {},
): Promise<T> {
  const attempts = o.attempts ?? 3;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let r = await call();
  for (let i = 1; i < attempts && transient(r); i++) {
    o.onRetry?.(i, r);
    await sleep(o.delayMs ?? 3000);
    r = await call();
  }
  return r;
}

export const settleCheckWasTransient = (s: SettleResponse) => !s.success && !s.transaction && isTransientCheckFailure(s.errorReason);

export async function confirmSettlement(
  s: SettleResponse,
  req: PaymentRequirements,
  lookup: TxLookup,
  o: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SettleResponse> {
  if (s.success || !s.transaction || !/^finalization_(failed|timeout)/.test(s.errorReason ?? "")) return s;
  const attempts = o.attempts ?? 6;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < attempts; i++) {
    const r = await lookup(s.transaction).catch(() => undefined);
    if (r?.finalized) {
      return transferMatches(r.transfers, req)
        ? { success: true, transaction: s.transaction, network: s.network, payer: s.payer, amount: req.amount }
        : { ...s, errorReason: "settlement_failed_on_chain" };
    }
    if (i < attempts - 1) await sleep(o.delayMs ?? 5000);
  }
  return { ...s, errorReason: `${SETTLEMENT_UNKNOWN}:${s.transaction}` };
}
