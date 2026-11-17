/**
 * Delegation to sub-agents, with one budget.
 *
 * Agents hire agents. The owner's agent (Kit) may hand a sub-agent a slice of its authority: "up to 15 USDR,
 * groceries only, these shops, until Friday". The IETF drafts on agent delegation chains require each link
 * to carry a subset of its parent's authority (draft-asor-wimse-agent-delegation-chain; attenuating agent
 * tokens) but say nothing about money. Signet adds budgets:
 *
 *  - The owner opts in: the mandate's `maxDelegationDepth` (default 0: no delegation at all).
 *  - Each link is signed by the delegating agent's own account (its badge's agentWallet) and names the
 *    sub-agent's badge, the sub-agent's holder key (it signs orders and requests with it), and limits that
 *    can only narrow: amounts, categories, merchants, hourly count, expiry, remaining depth.
 *  - One budget: the spending of every account in the chain is counted from chain (a spend proof per account)
 *    and each link's limits apply to the spending of its own sub-tree. Transfers between accounts of the
 *    chain (funding a sub-agent) are not spending, so nothing is counted twice.
 *  - One Stop: the owner's Stop revokes the root mandate's credential; every merchant checks it on every
 *    payment, so every sub-agent below is cut off with it.
 *
 * Fail closed: an unverifiable link, a widening, a broken parent hash or a missing spend proof is a no.
 */
import { hashOf } from "./canonical.js";
import { evaluateMandate, mandateHash, parseMandate, type Mandate, type MandateEvaluation, type PaymentIntent } from "./mandate.js";
import { signAs, verifySigned, type AccountSignature } from "./signing.js";
import type { SpendFrom, SpendProof } from "./spendproof.js";
import type { AccountProver, AccountVerifier, BadgeVerdict } from "./types.js";

/** No chain may be deeper than this, whatever the mandate says. */
export const MAX_DELEGATION_DEPTH = 4;

export interface Delegation {
  v: 1;
  /** mandateHash(root mandate) for the first link; delegationHash(previous link) after that. */
  parent: string;
  /** Badge of the delegating agent (the root mandate's agent for the first link). */
  delegator: string;
  /** Badge of the sub-agent. */
  delegate: string;
  /** The sub-agent's Ed25519 holder key: it signs each order and request with it. */
  holderKey: string;
  perPaymentLimit: string;
  dailyLimit: string;
  hardLimit: string;
  /** If non-empty, the only categories the sub-agent may buy without approval. */
  allowedCategories: string[];
  blockedCategories: string[];
  consentCategories: string[];
  /** If non-empty, the only merchant badges the sub-agent may pay. */
  merchants: string[];
  maxPaymentsPerHour?: number;
  /** How many further links the sub-agent may add below itself (0: it may not delegate). */
  maxDepth: number;
  /** The sub-agent account's next nonce and the last finalized height when this link was signed. */
  spendFrom: SpendFrom;
  validUntil: string;
}

export interface SignedDelegation {
  delegation: Delegation;
  /** By the delegator's account (its badge's agentWallet), over { delegationHash }. */
  signature: AccountSignature;
}

/** What a sub-agent sends with each payment, beside the root mandate. */
export interface DelegationProof {
  chain: SignedDelegation[];
  /** Spend proofs of the root agent's account and every intermediate delegate's, root first (the payer's own goes in MandateHeader.spendProof). */
  spendProofs: SpendProof[];
}

export const delegationHash = (d: Delegation) => hashOf(d);

export async function signDelegation(d: Delegation, delegator: AccountProver): Promise<SignedDelegation> {
  return { delegation: d, signature: await signAs(delegator, "signet-delegation", { delegationHash: delegationHash(d) }) };
}

const big = (s: string) => BigInt(s);
const minStr = (a: string, b: string) => (big(a) < big(b) ? a : b);

/** The authority the payer actually holds: the root mandate narrowed by every link, as a mandate. */
export function effectiveMandate(root: Mandate, chain: Delegation[]): Mandate {
  let m: Mandate = root;
  for (const d of chain) {
    const allowed = m.allowedCategories.length && d.allowedCategories.length ? d.allowedCategories.filter((c) => m.allowedCategories.includes(c)) : m.allowedCategories.length ? m.allowedCategories : d.allowedCategories;
    const merchants = m.merchantPolicy.allowlist.length && d.merchants.length ? d.merchants.filter((x) => m.merchantPolicy.allowlist.includes(x)) : m.merchantPolicy.allowlist.length ? m.merchantPolicy.allowlist : d.merchants;
    const perHour = m.maxPaymentsPerHour !== undefined && d.maxPaymentsPerHour !== undefined ? Math.min(m.maxPaymentsPerHour, d.maxPaymentsPerHour) : (m.maxPaymentsPerHour ?? d.maxPaymentsPerHour);
    m = parseMandate({
      ...m,
      agent: d.delegate,
      perPaymentLimit: minStr(m.perPaymentLimit, d.perPaymentLimit),
      dailyLimit: minStr(m.dailyLimit, d.dailyLimit),
      hardLimit: minStr(m.hardLimit, d.hardLimit),
      allowedCategories: allowed,
      blockedCategories: [...new Set([...m.blockedCategories, ...d.blockedCategories])],
      consentCategories: [...new Set([...m.consentCategories, ...d.consentCategories])],
      merchantPolicy: { ...m.merchantPolicy, allowlist: merchants },
      ...(perHour !== undefined ? { maxPaymentsPerHour: perHour } : {}),
      maxDelegationDepth: d.maxDepth,
      spendFrom: d.spendFrom,
      // The payer signs with its own holder key; the Stop switch stays the root's (see rootCredential).
      credential: root.credential ? { registry: root.credential.registry, holderKey: d.holderKey } : undefined,
      validUntil: Date.parse(d.validUntil) < Date.parse(m.validUntil) ? d.validUntil : m.validUntil,
    });
  }
  return m;
}

/** Issues where `child` would widen what `parent` (the effective mandate above it) allows. */
export function wideningIssues(parent: Mandate, child: Delegation): string[] {
  const issues: string[] = [];
  for (const k of ["perPaymentLimit", "dailyLimit", "hardLimit"] as const) if (!/^\d+$/.test(child[k]) || big(child[k]) > big(parent[k])) issues.push(`delegation_widens:${k}`);
  if (!(Date.parse(child.validUntil) <= Date.parse(parent.validUntil))) issues.push("delegation_widens:validUntil");
  if (!(Number.isInteger(child.maxDepth) && child.maxDepth >= 0 && child.maxDepth < (parent.maxDelegationDepth ?? 0))) issues.push("delegation_widens:maxDepth");
  if (parent.allowedCategories.length && !(child.allowedCategories.length && child.allowedCategories.every((c) => parent.allowedCategories.includes(c)))) issues.push("delegation_widens:allowedCategories");
  if (!parent.blockedCategories.every((c) => child.blockedCategories.includes(c))) issues.push("delegation_widens:blockedCategories");
  if (!parent.consentCategories.every((c) => child.consentCategories.includes(c))) issues.push("delegation_widens:consentCategories");
  const pm = parent.merchantPolicy.allowlist;
  if (pm.length && !(child.merchants.length && child.merchants.every((x) => pm.includes(x)))) issues.push("delegation_widens:merchants");
  if (parent.maxPaymentsPerHour !== undefined && !(child.maxPaymentsPerHour !== undefined && child.maxPaymentsPerHour <= parent.maxPaymentsPerHour)) issues.push("delegation_widens:maxPaymentsPerHour");
  return issues;
}

/** One account of the chain whose spending counts: the root agent's, then each delegate's. */
export interface ChainAccount {
  badge: string;
  account: string;
  spendFrom?: SpendFrom;
}

export interface ChainCheck {
  issues: string[];
  /** Effective mandate at each level: [root, after link 1, …]; the last is the payer's. */
  levels: Mandate[];
  accounts: ChainAccount[];
}

/**
 * Verifies a delegation chain under a root mandate whose owner signature was already checked. `badges`
 * resolves a badge to its registry verdict (owner, agentWallet, verified), as merchants already do.
 */
export async function checkDelegationChain(
  root: Mandate,
  chain: SignedDelegation[],
  ctx: { payer: string; badges: (badge: string) => Promise<BadgeVerdict>; verifier: AccountVerifier; now?: Date },
): Promise<ChainCheck> {
  const levels: Mandate[] = [root];
  const accounts: ChainAccount[] = [];
  const fail = (issues: string[]): ChainCheck => ({ issues, levels, accounts });
  if (!Array.isArray(chain) || chain.length === 0) return fail(["delegation_missing"]);
  if (chain.length > MAX_DELEGATION_DEPTH) return fail(["delegation_too_deep"]);
  if (!root.spendFrom) return fail(["delegation_needs_spend_from"]);
  const rootAgent = await ctx.badges(root.agent);
  if (!rootAgent.verified || !rootAgent.agentWallet) return fail(["delegation_root_agent_unverified"]);
  accounts.push({ badge: root.agent, account: rootAgent.agentWallet, spendFrom: root.spendFrom });
  let parentHash = mandateHash(root);
  let delegatorAccount = rootAgent.agentWallet;
  let delegator = root.agent;
  const now = (ctx.now ?? new Date()).getTime();
  for (const [i, sd] of chain.entries()) {
    const d = sd?.delegation;
    if (!d || d.v !== 1 || typeof d.delegate !== "string" || !/^[0-9a-f]{64}$/i.test(String(d.holderKey))) return fail([`delegation_malformed:${i}`]);
    const issues: string[] = [];
    if (d.parent !== parentHash) issues.push(`delegation_parent_mismatch:${i}`);
    if (d.delegator !== delegator) issues.push(`delegation_wrong_delegator:${i}`);
    if (!(Date.parse(d.validUntil) > now)) issues.push(`delegation_expired:${i}`);
    if (!d.spendFrom || !/^\d+$/.test(String(d.spendFrom.nonce)) || !/^\d+$/.test(String(d.spendFrom.height))) issues.push(`delegation_needs_spend_from:${i}`);
    if (!(await verifySigned(ctx.verifier, sd.signature, "signet-delegation", { delegationHash: delegationHash(d) }, [delegatorAccount]))) issues.push(`delegation_bad_signature:${i}`);
    issues.push(...wideningIssues(levels.at(-1)!, d).map((x) => `${x}:${i}`));
    const sub = await ctx.badges(d.delegate);
    if (!sub.verified || !sub.agentWallet) issues.push(`delegation_delegate_unverified:${i}`);
    if (issues.length) return fail(issues);
    levels.push(effectiveMandate(levels.at(-1)!, [d]));
    accounts.push({ badge: d.delegate, account: sub.agentWallet!, spendFrom: d.spendFrom });
    parentHash = delegationHash(d);
    delegatorAccount = sub.agentWallet!;
    delegator = d.delegate;
  }
  if (delegator !== ctx.payer) return fail(["delegation_not_for_payer"]);
  return { issues: [], levels, accounts };
}

/**
 * The payment against every level of the chain: level k's limits apply to the spending of accounts k..n
 * (its own sub-tree). Deny anywhere is deny; approval needed anywhere goes to the owner.
 */
export function evaluateChain(
  levels: Mandate[],
  intent: PaymentIntent,
  perAccount: { spentToday: bigint; paymentsLastHour?: number; recent?: { amount: bigint; time: number }[] }[],
  now = new Date(),
): MandateEvaluation {
  const deny: string[] = [];
  const consent: string[] = [];
  let first: MandateEvaluation | undefined;
  for (const [k, m] of levels.entries()) {
    const below = perAccount.slice(k);
    const spent = below.reduce((s, a) => s + a.spentToday, 0n);
    const hour = below.some((a) => a.paymentsLastHour === undefined) ? undefined : below.reduce((s, a) => s + a.paymentsLastHour!, 0);
    const recent = below.some((a) => a.recent === undefined) ? undefined : below.flatMap((a) => a.recent!);
    const ev = evaluateMandate(m, intent, spent, now, { paymentsLastHour: hour, recent });
    first ??= ev;
    if (ev.decision === "deny") deny.push(...ev.reasons);
    if (ev.decision === "consent") consent.push(...ev.reasons);
  }
  const base = { spentToday: first!.spentToday, projectedToday: first!.projectedToday };
  if (deny.length) return { decision: "deny", reasons: [...new Set(deny)], ...base };
  if (consent.length) return { decision: "consent", reasons: [...new Set(consent)], ...base };
  return { decision: "allow", reasons: ["within_mandate"], ...base };
}
