import { MandateSchema, mandateHash } from "./mandate.js";

/**
 * Compiles an owner-signed Signet mandate into a Concordium Protocol-Level Lock ("simpleV0") spec.
 *
 * Pure: no SDK, no network. The devnet tool (devnet/lock.ts, alpha web-sdk) turns the spec into a real
 * `lockCreate` operation (`LockConfig.simpleV0(recipients, expiry, grants, tokens, keepAlive, memo, metadata)`).
 * Locks are PLT-only and immutable after creation; funds stay on the owner's account but the owner cannot
 * spend them while locked; after expiry anyone holding `cancel` (and the protocol) can always unwind them.
 *
 * Mapping (mandate -> lock):
 *   asset            -> tokens: [asset]                    (refused for "CCD": locks are PLT-only)
 *   allowlist        -> recipients: merchant ACCOUNTS       (input: the mandate's allowlist holds merchant
 *                                                          badges; the caller resolves them to accounts via the
 *                                                          signed directory. Never "any", never empty.)
 *   hardLimit        -> ceiling on the funding amount       (input amount, atomic units, 0 < amount <= hardLimit)
 *   validUntil       -> expiry = min(validUntil, requested) (a requested expiry after validUntil is refused, not
 *                                                          clamped, so the owner's choice is never silently changed)
 *   owner            -> grants: owner {fund, release, cancel}
 *   (agentWallet)    -> grants: agent {send}                (input: the badge's agentWallet account)
 *   mandateHash      -> metadata.signet.mandate             (binds the lock to the published mandate)
 *
 * Not expressible in a simple lock (still enforced by Signet's merchant-side checks, not by the chain):
 * perPaymentLimit, dailyLimit, categories, consent rules, requireVerifiedBadge/requireBusinessOwner, validFrom.
 * A mandate whose validFrom is still in the future is refused, since a lock has no start time.
 *
 * Fail closed: every problem is returned as an issue string; a spec is returned only when there are none.
 */

export type LockCapability = "fund" | "send" | "release" | "cancel";

export interface LockGrantSpec {
  account: string;
  roles: LockCapability[];
}

export interface LockSpec {
  variant: "simpleV0";
  /** PLT token id (the mandate's asset). */
  token: string;
  /** Merchant accounts the agent may send to. */
  recipients: string[];
  /** Funding amount, atomic units of `token` (the mandate's unit). */
  amount: string;
  /** ISO timestamp; the lock's expiry. */
  expiry: string;
  expiryEpochSeconds: number;
  grants: LockGrantSpec[];
  keepAlive: boolean;
  /** Owner account: funds the lock; locked funds stay here. */
  owner: string;
  /** Agent account: holds only `send`. */
  agent: string;
  /** Lock metadata (JSON, CBOR-encoded by the devnet tool). */
  metadata: { name: string; signet: { mandate: string; v: 1 } };
}

export interface CompileLockInput {
  /** The mandate (or a signed mandate `{ mandate, ownerSignature }`). Checked against MandateSchema. */
  mandate: unknown;
  /** The agent's own account (the badge's agentWallet). */
  agentAccount: string;
  /** Merchant accounts allowed to receive funds. */
  merchantAccounts: string[];
  /** Amount to lock, atomic units of the mandate's asset. */
  amount: bigint | string;
  /** Requested expiry; defaults to the mandate's validUntil. */
  expiry?: Date | string;
  /** Keep the lock alive after it is emptied, so the owner can top it up. Default true. */
  keepAlive?: boolean;
  /** Chain parameter (P11): maximum lock duration in seconds, when known. */
  maxDurationSeconds?: number;
  now?: Date;
}

/** Concordium account addresses are 50 Base58 characters. */
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

export function compileLock(input: CompileLockInput): { issues: string[]; spec?: LockSpec } {
  const raw = input.mandate as { mandate?: unknown } | undefined;
  const candidate = raw && typeof raw === "object" && "mandate" in raw ? raw.mandate : input.mandate;
  const parsed = MandateSchema.safeParse(candidate);
  if (!parsed.success) return { issues: ["mandate_malformed"] };
  const m = parsed.data;
  const now = input.now ?? new Date();
  const issues: string[] = [];

  // Token: PLT only.
  if (m.asset.trim().toUpperCase() === "CCD") issues.push("lock_asset_ccd_not_plt");

  // Accounts.
  const owner = m.owner;
  const agent = input.agentAccount;
  if (!ACCOUNT_RE.test(owner)) issues.push("lock_owner_not_account");
  if (typeof agent !== "string" || !ACCOUNT_RE.test(agent)) issues.push("lock_agent_not_account");
  else if (agent === owner) issues.push("lock_agent_is_owner");

  const recipients = [...new Set(Array.isArray(input.merchantAccounts) ? input.merchantAccounts : [])];
  if (recipients.length === 0) issues.push("lock_no_recipients");
  for (const r of recipients) {
    if (typeof r !== "string" || !ACCOUNT_RE.test(r)) issues.push(`lock_recipient_not_account:${String(r)}`);
    else if (r === agent) issues.push("lock_recipient_is_agent");
    else if (r === owner) issues.push("lock_recipient_is_owner");
  }

  // Amount: 0 < amount <= hardLimit.
  let amount: bigint | undefined;
  try {
    amount = typeof input.amount === "bigint" ? input.amount : /^\d+$/.test(String(input.amount)) ? BigInt(input.amount) : undefined;
  } catch {
    amount = undefined;
  }
  if (amount === undefined) issues.push("lock_amount_malformed");
  else if (amount <= 0n) issues.push("lock_amount_not_positive");
  else if (amount > BigInt(m.hardLimit)) issues.push("lock_amount_over_hard_limit");

  // Expiry: min(validUntil, requested); refuse past, after validUntil, or over the chain's max duration.
  const until = Date.parse(m.validUntil);
  const requested = input.expiry === undefined ? until : input.expiry instanceof Date ? input.expiry.getTime() : Date.parse(input.expiry);
  if (Number.isNaN(requested)) issues.push("lock_expiry_malformed");
  else if (requested > until) issues.push("lock_expiry_after_mandate");
  const expiryMs = Number.isNaN(requested) ? until : Math.min(until, requested);
  if (!(expiryMs > now.getTime())) issues.push("lock_expiry_in_past");
  if (input.maxDurationSeconds !== undefined && expiryMs - now.getTime() > input.maxDurationSeconds * 1000) {
    issues.push("lock_duration_too_long");
  }
  if (m.validFrom !== undefined && !(now.getTime() >= Date.parse(m.validFrom))) issues.push("mandate_not_yet_valid");

  if (issues.length) return { issues };

  const expirySeconds = Math.floor(expiryMs / 1000);
  return {
    issues: [],
    spec: {
      variant: "simpleV0",
      token: m.asset,
      recipients,
      amount: amount!.toString(),
      expiry: new Date(expirySeconds * 1000).toISOString(),
      expiryEpochSeconds: expirySeconds,
      grants: [
        { account: owner, roles: ["fund", "release", "cancel"] },
        { account: agent, roles: ["send"] },
      ],
      keepAlive: input.keepAlive ?? true,
      owner,
      agent,
      metadata: { name: "Signet mandate allowance", signet: { mandate: mandateHash(m), v: 1 } },
    },
  };
}
