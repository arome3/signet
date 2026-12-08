import { z } from "zod";
import { hashOf } from "./canonical.js";
import { type AccountSignature, signAs, verifySigned } from "./signing.js";
import type { AccountProver, AccountVerifier } from "./types.js";

const isoDate = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "not an ISO date");

/**
 * A Mandate is the owner's signed statement of what their agent may do with money.
 * Its hash is published in the agent's CIS-8004 metadata (key `signet.mandate`), so any
 * counterparty can see the agent's declared limits and check that the agent stayed inside them.
 *
 * Amounts are atomic units of `asset` (e.g. USDR has 6 decimals: 1_000_000 = 1 USDR).
 */
export const MandateSchema = z.object({
  version: z.literal(1),
  /**
   * Badge (CIS-2 token address, Base58Check) of the agent this mandate governs, or for an external agent
   * without a badge its CAIP-10 account id ("eip155:84532:0x...", see core/external-agent.ts).
   */
  agent: z.string().min(5),
  /** Concordium account of the accountable owner (human or business). */
  owner: z.string().min(5),
  /** PLT symbol or "CCD". */
  asset: z.string().min(1),
  /** Above this amount for a single payment the owner must consent. */
  perPaymentLimit: z.string().regex(/^\d+$/),
  /** Above this total for the UTC day (including the new payment) the owner must consent. */
  dailyLimit: z.string().regex(/^\d+$/),
  /** Never pay more than this in one payment, even with consent. */
  hardLimit: z.string().regex(/^\d+$/),
  /**
   * Velocity limit: more payments than this within any hour need the owner's approval (a runaway loop
   * meets the owner after N payments, whatever their size). Merchants count from chain (spend proof).
   */
  maxPaymentsPerHour: z.number().int().positive().optional(),
  /**
   * Delegation to sub-agents (core/delegation.ts): how many links of sub-agents may hang below this
   * agent. Absent or 0: the agent may not delegate (the owner must opt in).
   */
  maxDelegationDepth: z.number().int().min(0).max(4).optional(),
  /**
   * Company mode: an approval matrix. When a payment needs approval, it needs `required` approvals from
   * distinct `approvers` (directors' accounts), by the highest tier whose `above` the amount exceeds
   * (one approval when no tier applies). Each approver signs or proves from their own account.
   */
  approvals: z
    .object({
      approvers: z.array(z.string().min(5)).min(1).max(10),
      tiers: z.array(z.object({ above: z.string().regex(/^\d+$/), required: z.number().int().min(1) })).min(1),
    })
    .refine((a) => a.tiers.every((t) => t.required <= new Set(a.approvers).size), { message: "a tier needs more approvers than listed" })
    .optional(),
  /**
   * Split-purchase detection: payments within this many minutes are added up. If they cross the
   * per-payment limit although each is under it, the owner is asked (a purchase split to dodge approval,
   * even across different suppliers: merchants count from chain).
   */
  splitWindowMinutes: z.number().int().min(1).max(1440).optional(),
  /** If non-empty, only these categories may be bought without consent. */
  allowedCategories: z.array(z.string()).default([]),
  /** Never buy these categories. */
  blockedCategories: z.array(z.string()).default([]),
  /** Always ask the owner before buying these categories. */
  consentCategories: z.array(z.string()).default([]),
  merchantPolicy: z
    .object({
      /** Counterparty must hold an Active Verified-by-Concordium badge with a matching card hash. */
      requireVerifiedBadge: z.boolean().default(true),
      /** Counterparty's owner account must come from a business identity provider. */
      requireBusinessOwner: z.boolean().default(false),
      /** If non-empty, only these merchant badges may be paid. */
      allowlist: z.array(z.string()).default([]),
    })
    .prefault({}),
  /**
   * The mandate's CIS-4 credential (see core/credential.ts): the owner's registry ("index,subindex") and
   * the agent's holder key. When present, merchants refuse to settle unless it is Active on chain and the
   * agent signs each order with the holder key, so revoking it stops the agent everywhere at once.
   */
  credential: z
    .object({
      registry: z.string().regex(/^\d+,\d+$/),
      holderKey: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .optional(),
  /**
   * External agent (core/external-agent.ts): the agent's EVM key, which the owner bound to their account in
   * the CIS-8 External Key Registry `registry` ("index,subindex"). Merchants refuse to settle unless that
   * binding is Active and owned by `owner` on chain, and the agent signed this order with the key.
   */
  external: z
    .object({
      registry: z.string().regex(/^\d+,\d+$/),
      namespace: z.string().regex(/^eip155:\d{1,20}$/),
      keyType: z.enum(["secp256k1-compressed", "secp256k1-uncompressed"]),
      publicKey: z.string().regex(/^([0-9a-f]{66}|[0-9a-f]{130})$/),
      /**
       * EVM payments from a smart wallet (a Safe, as XDC AI uses) instead of the key's own address: merchants
       * read the wallet's owners from chain and require the bound key among them, and count the wallet's spending.
       */
      wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
    })
    .optional(),
  /**
   * Shared budget counter (core/spendproof.ts): the agent account's next nonce and the last finalized
   * block height when the mandate was signed. With it, merchants compute the agent's spending from chain
   * (a nonce-complete list of its transactions) instead of trusting a statement.
   */
  spendFrom: z.object({ nonce: z.string().regex(/^\d+$/), height: z.string().regex(/^\d+$/) }).optional(),
  /** ISO timestamp before which the mandate is not yet in force (optional). */
  validFrom: isoDate.optional(),
  /** ISO timestamp after which the mandate is void. */
  validUntil: isoDate,
});

export type Mandate = z.infer<typeof MandateSchema>;

export function parseMandate(input: unknown): Mandate {
  return MandateSchema.parse(input);
}

export function mandateHash(m: Mandate): string {
  return hashOf(m);
}

/** What the agent is about to do, as seen from the buyer side. */
export interface PaymentIntent {
  merchant: {
    badge: string;
    verified: boolean;
    business: boolean;
    domainVerified?: boolean;
  };
  asset: string;
  amount: bigint;
  categories: string[];
  description: string;
}

export type Decision = "allow" | "consent" | "deny";

export interface MandateEvaluation {
  decision: Decision;
  /** Machine-readable reasons, e.g. "daily_limit_exceeded". */
  reasons: string[];
  spentToday: bigint;
  projectedToday: bigint;
}

/**
 * Pure policy check. Deny beats consent beats allow.
 * `spentToday` is the sum of settled payments for the agent in the current UTC day.
 */
export function evaluateMandate(
  m: Mandate,
  intent: PaymentIntent,
  spentToday: bigint,
  now: Date = new Date(),
  /**
   * The agent's recent payments, when the caller can count them: needed for maxPaymentsPerHour and
   * splitWindowMinutes (`recent`: outgoing payments of the last 24 hours, amount and time).
   */
  history: { paymentsLastHour?: number; recent?: { amount: bigint; time: number }[]; /** Paid out since the mandate started (with holds in progress), when the caller can count it. */ spentTotal?: bigint } = {},
): MandateEvaluation {
  const deny: string[] = [];
  const consent: string[] = [];
  const projected = spentToday + intent.amount;

  const until = Date.parse(m.validUntil);
  if (Number.isNaN(until) || now.getTime() > until) deny.push("mandate_expired");
  if (m.validFrom !== undefined && !(now.getTime() >= Date.parse(m.validFrom))) deny.push("mandate_not_yet_valid");
  if (intent.asset !== m.asset) deny.push("asset_not_allowed");
  // The total limit: never past it, whatever the owner approves. One payment over it is refused outright; with the
  // spending since the mandate started counted (agent's ledger, merchant's spend proof), so is any payment that
  // would take the total past it.
  if (intent.amount > BigInt(m.hardLimit) || (history.spentTotal !== undefined && history.spentTotal + intent.amount > BigInt(m.hardLimit))) deny.push("hard_limit_exceeded");

  const mp = m.merchantPolicy;
  if (mp.requireVerifiedBadge && !intent.merchant.verified) deny.push("merchant_not_verified");
  if (mp.requireBusinessOwner && !intent.merchant.business) deny.push("merchant_not_business");
  if (mp.allowlist.length > 0 && !mp.allowlist.includes(intent.merchant.badge)) deny.push("merchant_not_allowlisted");

  for (const c of intent.categories) {
    if (m.blockedCategories.includes(c)) deny.push(`category_blocked:${c}`);
    if (m.consentCategories.includes(c)) consent.push(`category_needs_consent:${c}`);
    if (m.allowedCategories.length > 0 && !m.allowedCategories.includes(c)) consent.push(`category_not_preapproved:${c}`);
  }

  if (intent.amount > BigInt(m.perPaymentLimit)) consent.push("per_payment_limit_exceeded");
  if (projected > BigInt(m.dailyLimit)) consent.push("daily_limit_exceeded");
  if (m.maxPaymentsPerHour !== undefined) {
    // Fail closed: a limit that cannot be counted is not a pass; the owner is asked.
    if (history.paymentsLastHour === undefined) consent.push("velocity_unverifiable");
    else if (history.paymentsLastHour + 1 > m.maxPaymentsPerHour) consent.push("velocity_limit_exceeded");
  }
  if (m.splitWindowMinutes !== undefined && intent.amount <= BigInt(m.perPaymentLimit)) {
    if (history.recent === undefined) consent.push("split_unverifiable");
    else {
      const since = now.getTime() - m.splitWindowMinutes * 60_000;
      const inWindow = history.recent.filter((p) => p.time > since);
      const sum = inWindow.reduce((s, p) => s + p.amount, 0n) + intent.amount;
      if (inWindow.length > 0 && sum > BigInt(m.perPaymentLimit)) consent.push("split_purchase_suspected");
    }
  }

  if (deny.length) return { decision: "deny", reasons: deny, spentToday, projectedToday: projected };
  if (consent.length) return { decision: "consent", reasons: consent, spentToday, projectedToday: projected };
  return { decision: "allow", reasons: ["within_mandate"], spentToday, projectedToday: projected };
}

/** How many distinct approvals a payment of `amount` needs when it needs approval (company mode). */
export function requiredApprovals(m: Mandate, amount: bigint): number {
  if (!m.approvals) return 1;
  let req = 1;
  for (const t of m.approvals.tiers) if (amount > BigInt(t.above) && t.required > req) req = t.required;
  return req;
}

export function formatAmount(atomic: bigint | string, decimals = 6, symbol = ""): string {
  const v = BigInt(atomic);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}${frac ? "." + frac : ""}${symbol ? " " + symbol : ""}`;
}

// ---- Owner signature -------------------------------------------------------------------------

/**
 * A mandate plus the owner's signature over its hash. The agent holds this and shows it to every
 * merchant (header X-SIGNET-MANDATE); the hash alone is published in the badge's CIS-8004 metadata.
 * Changing any limit changes the hash, so the agent cannot raise its own limits.
 */
export interface SignedMandate {
  mandate: Mandate;
  ownerSignature: AccountSignature;
}

export async function signMandate(m: Mandate, owner: AccountProver): Promise<SignedMandate> {
  if (owner.account !== m.owner) throw new Error("only the account named as the mandate's owner can sign it");
  return { mandate: m, ownerSignature: await signAs(owner, "signet-mandate", { mandateHash: mandateHash(m) }) };
}

/**
 * Checks a signed mandate received from anywhere (fail closed: malformed input is an issue, never
 * an exception). Both values come from the agent's registry entry:
 *   - `publishedHash` is its `signet.mandate` metadata; when missing the mandate is refused, because
 *     nothing ties it to the badge.
 *   - `owner` is the badge's CIS-2 owner, the only account the contract lets write that metadata. The
 *     mandate must name it as owner: otherwise an agent that owns its own badge could invent an "owner",
 *     have that throwaway key sign any limits, and publish the hash itself.
 */
export async function checkSignedMandate(
  input: unknown,
  expected: { agent: string; owner: string | undefined; publishedHash: string | undefined },
  verifier: AccountVerifier,
): Promise<{ issues: string[]; mandate?: Mandate; hash?: string }> {
  const sm = input as Partial<SignedMandate> | undefined;
  const parsed = MandateSchema.safeParse(sm?.mandate);
  if (!sm || !parsed.success) return { issues: ["mandate_malformed"] };
  const mandate = parsed.data;
  const hash = mandateHash(mandate);
  const issues: string[] = [];
  if (!expected.owner || mandate.owner !== expected.owner) issues.push("mandate_owner_not_badge_owner");
  if (sm.ownerSignature?.account !== mandate.owner) issues.push("mandate_signer_not_owner");
  else if (!(await verifySigned(verifier, sm.ownerSignature, "signet-mandate", { mandateHash: hash }))) issues.push("mandate_bad_signature");
  if (mandate.agent !== expected.agent) issues.push("mandate_wrong_agent");
  if (!expected.publishedHash) issues.push("mandate_not_published");
  else if (expected.publishedHash !== hash) issues.push("mandate_hash_not_published_value");
  return { issues, mandate, hash };
}

// ---- Spend-so-far statement ------------------------------------------------------------------

/**
 * The agent's signed statement of what it has already paid today, bound to one order. The merchant
 * cannot see the agent's payments at other merchants, so this is an attested figure: the merchant
 * checks it is signed by the agent's proven account, is for today and this order, and is not below
 * what the merchant itself has received from the agent today. A false statement is signed evidence.
 */
export interface SpendStatement {
  agent: string;
  asset: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Atomic units already settled today, before this order. */
  spent: string;
  orderHash: string;
}

export interface SignedSpend {
  statement: SpendStatement;
  signature: AccountSignature;
}

export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

export async function signSpend(s: SpendStatement, agentAccount: AccountProver): Promise<SignedSpend> {
  return { statement: s, signature: await signAs(agentAccount, "signet-spend", s) };
}

/** Returns issues, plus the attested amount when the statement is usable. */
export async function checkSpend(
  input: unknown,
  expected: { agent: string; asset: string; orderHash: string; account: string; atLeast: bigint; now?: Date },
  verifier: AccountVerifier,
): Promise<{ issues: string[]; spent?: bigint }> {
  const s = input as Partial<SignedSpend> | undefined;
  const st = s?.statement;
  if (!st || typeof st.spent !== "string" || !/^\d+$/.test(st.spent)) return { issues: ["spend_statement_malformed"] };
  const issues: string[] = [];
  if (st.agent !== expected.agent) issues.push("spend_wrong_agent");
  if (st.asset !== expected.asset) issues.push("spend_wrong_asset");
  if (st.day !== utcDay(expected.now)) issues.push("spend_wrong_day");
  if (st.orderHash !== expected.orderHash) issues.push("spend_wrong_order");
  if (!(await verifySigned(verifier, s.signature, "signet-spend", st, [expected.account]))) issues.push("spend_bad_signature");
  const spent = BigInt(st.spent);
  if (spent < expected.atLeast) issues.push("spend_understated");
  return { issues, spent };
}
