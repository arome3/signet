import { createInterface } from "node:readline/promises";
import { sha256Hex } from "./canonical.js";
import { formatAmount, requiredApprovals, type Mandate } from "./mandate.js";
import { signAs, verifySigned } from "./signing.js";
import { approvalContext, checkPersonApproval, checkWalletApproval, orderResource, personSpec, readRequest } from "./proofs.js";
import type { AccountProver, AccountVerifier, ConsentProvider, ConsentRequest, ConsentResult, PresentationChecker, PresentationWallet, ProofRequester, ProofStatement } from "./types.js";

/** The exact sentence the owner approves. Its hash is what the audit trail commits to. */
export function consentText(r: ConsentRequest, decimals = 6): string {
  const who = r.merchantName ? `${r.merchantName} (${r.merchantBadge})` : r.merchantBadge;
  if (isRefundRequest(r))
    return `I approve my agent ${r.agent} asking ${who} to refund ${formatAmount(r.amount, decimals, r.asset)} for order ${r.orderId}: ${r.summary}.`;
  return (
    `I approve my agent ${r.agent} paying ${formatAmount(r.amount, decimals, r.asset)} to ${who} ` +
    `for order ${r.orderId}: ${r.summary}. Reason asked: ${r.reasons.join(", ")}.`
  );
}

/**
 * A strong case: going over the day's limit, a category the owner asked to be consulted on, or what looks
 * like one purchase split into small ones. These ask for a second proof (a verified person, in the ID app)
 * on top of the owner's wallet approval. Going over the per-payment limit alone does not.
 */
export function strongCase(r: Pick<ConsentRequest, "reasons">): boolean {
  if (isRefundRequest(r)) return false;
  return r.reasons.some((x) => x === "daily_limit_exceeded" || x === "split_purchase_suspected" || x.startsWith("category_needs_consent:"));
}

/**
 * A big purchase: more than twice the one-payment limit. The owner's side treats it as a strong case too (wallet,
 * then a verified person in the ID app). It is not in the signed mandate, so merchants need not know it.
 */
export const bigPurchase = (r: Pick<ConsentRequest, "reasons" | "amount">, perPaymentLimit: bigint | string) => !isRefundRequest(r) && BigInt(r.amount) > 2n * BigInt(perPaymentLimit);

/** strongCase, plus big purchases for this mandate. */
export function strongFor(m: Pick<Mandate, "perPaymentLimit">) {
  return (r: Pick<ConsentRequest, "reasons" | "amount">) => strongCase(r) || bigPurchase(r, m.perPaymentLimit);
}

/** A complaint after a short or wrong delivery: the owner approves asking for money back, not paying. */
export const isRefundRequest = (r: Pick<ConsentRequest, "reasons">) => r.reasons.includes("delivery_shortfall");

/** What the owner signs when approving: binds the approval to one order, amount and merchant. */
export function approvalPayload(a: { agent: string; orderHash: string; merchant: string; amount: bigint | string; asset: string; textHash: string }) {
  return { agent: a.agent, orderHash: a.orderHash, merchant: a.merchant, amount: a.amount.toString(), asset: a.asset, textHash: a.textHash };
}

async function signedResult(r: ConsentRequest, approved: boolean, method: ConsentResult["method"], owner?: AccountProver): Promise<ConsentResult> {
  const textHash = sha256Hex(consentText(r));
  if (!approved || !owner) return { approved, method, textHash };
  if (owner.account !== r.owner) throw new Error("consent signer is not the mandate owner");
  const ownerSignature = await signAs(owner, "signet-approval", approvalPayload({ ...r, merchant: r.merchantBadge, textHash }));
  return { approved, method, textHash, ownerSignature };
}

/**
 * Simulated owner (tests, offline demo). Pass the owner's prover so approvals are signed and a
 * merchant can verify them; without it, approvals are unsigned and merchants will refuse them.
 */
export class AutoConsent implements ConsentProvider {
  constructor(
    private readonly approve: boolean | ((r: ConsentRequest) => boolean) = true,
    private readonly owner?: AccountProver,
  ) {}
  async request(r: ConsentRequest): Promise<ConsentResult> {
    const approved = typeof this.approve === "function" ? this.approve(r) : this.approve;
    return signedResult(r, approved, "auto", this.owner);
  }
}

/** The owner at the terminal. With the owner's key loaded, a "y" is signed so merchants can check it. */
export class TerminalConsent implements ConsentProvider {
  constructor(private readonly owner?: AccountProver) {}
  async request(r: ConsentRequest): Promise<ConsentResult> {
    const text = consentText(r);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`\n[owner consent] ${text}\nApprove? (y/N) `);
    rl.close();
    return signedResult(r, /^y(es)?$/i.test(answer.trim()), "terminal", this.owner);
  }
}

/**
 * The owner approves in their own Concordium wallet (Browser Wallet or ID App), not by handing the
 * agent a key. The agent anchors a request (CCDVRA) whose context string is the hash of exactly this
 * approval and whose resource is the order; the owner's wallet shows it and answers with a zero-knowledge
 * presentation from the owner's account credential (by default: "my ID document is valid", nothing
 * revealed). The merchant checks that presentation against the chain and the mandate owner.
 */
export class WalletConsent implements ConsentProvider {
  constructor(
    private readonly requester: ProofRequester,
    private readonly wallet: PresentationWallet,
    private readonly opts: {
      issuers: number[];
      statements?: ProofStatement[];
      /**
       * Strong approvals: for a strong case, after the owner's wallet approval the same approval goes to the
       * ID app for a verified person to confirm. Checked here before paying (fail closed), and by the merchant.
       */
      strong?: { checker: PresentationChecker; issuers?: number[]; when?: (r: ConsentRequest) => boolean };
    },
  ) {}

  async request(r: ConsentRequest): Promise<ConsentResult> {
    const text = consentText(r);
    const textHash = sha256Hex(text);
    const request = await this.requester.create({
      resourceId: orderResource(r.orderHash),
      contextString: approvalContext({ ...r, merchant: r.merchantBadge, textHash }),
      issuers: this.opts.issuers,
      statements: this.opts.statements ?? [{ type: "valid_id" }],
      info: { app: "signet", kind: "approval", order: r.orderHash, textHash },
    });
    const requestAnchorTx = readRequest(request)?.anchorTx;
    const strong = this.opts.strong && (this.opts.strong.when ?? strongCase)(r) ? this.opts.strong : undefined;
    const presentation = await this.wallet.present(request, {
      title: isRefundRequest(r) ? "Approve a refund request" : "Approve a payment by your agent",
      text,
      card: { kind: isRefundRequest(r) ? "refund" : "payment", merchant: r.merchantName ?? r.merchantBadge, amount: r.amount.toString(), asset: r.asset, summary: r.summary, reasons: r.reasons, ...(strong ? { step: { n: 1, of: 2 } } : {}) },
    });
    if (!presentation) return { approved: false, method: "concordium-wallet", textHash, requestAnchorTx };
    const approved: ConsentResult = { approved: true, method: "concordium-wallet", textHash, requestAnchorTx, wallet: { request, presentation } };
    if (!strong) return approved;
    // Second step: a verified person confirms exactly this approval in the ID app.
    const a = { ...r, merchant: r.merchantBadge, textHash };
    const personRequest = await this.requester.create(personSpec(a, strong.issuers ?? this.opts.issuers));
    const personPresentation = await this.wallet.present(personRequest, {
      title: "Confirm in the Concordium ID app",
      text: `A verified person confirms: ${text}`,
      card: { kind: "person", merchant: r.merchantName ?? r.merchantBadge, amount: r.amount.toString(), asset: r.asset, summary: r.summary, reasons: r.reasons, step: { n: 2, of: 2 } },
    });
    const personRequestAnchorTx = readRequest(personRequest)?.anchorTx;
    const refused: ConsentResult = { approved: false, method: "concordium-wallet", textHash, requestAnchorTx, personRequestAnchorTx };
    if (!personPresentation) return refused;
    const person = { request: personRequest, presentation: personPresentation };
    const chk = await checkPersonApproval(person, a, strong.checker);
    if (chk.issues.length) {
      console.error(`[signet] verified-person step failed: ${chk.issues.join(", ")}`);
      return refused;
    }
    return { ...approved, person, personRequestAnchorTx };
  }
}

/**
 * Merchant side: is this a verifiable owner approval of exactly this order? Either a signature by the
 * owner's account, or a wallet presentation from the owner's account credential (needs `checker`;
 * without one a wallet approval is refused: fail closed).
 */
export async function checkApproval(
  c: ConsentResult | undefined,
  expected: { owner: string; agent: string; orderHash: string; merchant: string; amount: string; asset: string },
  verifier: AccountVerifier,
  checker?: PresentationChecker,
): Promise<{ issues: string[]; auditAnchorTx?: string }> {
  if (!c) return { issues: ["approval_required"] };
  if (c.approved !== true) return { issues: ["approval_not_given"] };
  if (typeof c.textHash !== "string") return { issues: ["approval_unverifiable"] };
  let owner: { issues: string[]; auditAnchorTx?: string };
  if (c.ownerSignature) {
    const ok = await verifySigned(verifier, c.ownerSignature, "signet-approval", approvalPayload({ ...expected, textHash: c.textHash }), [expected.owner]);
    owner = { issues: ok ? [] : ["approval_bad_signature"] };
  } else if (c.wallet && checker) {
    const r = await checkWalletApproval(c.wallet, { ...expected, textHash: c.textHash }, checker);
    owner = { issues: r.issues, auditAnchorTx: r.auditAnchorTx };
  } else return { issues: ["approval_unverifiable"] };
  // A verified-person proof that comes along must hold too: a bad one is never ignored (fail closed).
  if (owner.issues.length || c.person === undefined) return owner;
  if (!checker || !c.person || typeof c.person !== "object") return { issues: ["person_unverifiable"] };
  const p = await checkPersonApproval(c.person, { ...expected, textHash: c.textHash }, checker);
  return { issues: p.issues, auditAnchorTx: owner.auditAnchorTx };
}

/**
 * Company mode: a payment that needs approval needs a quorum of directors (the mandate's approval matrix).
 * Each director answers through their own provider (their wallet, or a signing key in the demo) for their
 * own account; the agent asks them in turn until the tier is met. One approval is the result, the rest
 * ride along in `quorum`, and the merchant counts distinct, verified directors.
 */
export class QuorumConsent implements ConsentProvider {
  constructor(
    private readonly mandate: Mandate,
    private readonly directors: { account: string; provider: ConsentProvider }[],
  ) {}

  async request(r: ConsentRequest): Promise<ConsentResult> {
    const need = requiredApprovals(this.mandate, r.amount);
    const got: ConsentResult[] = [];
    let last: ConsentResult | undefined;
    for (const d of this.directors) {
      if (got.length >= need) break;
      last = await d.provider.request({ ...r, owner: d.account });
      if (last.approved) got.push({ ...last, approver: d.account });
    }
    if (got.length < need) return { approved: false, method: last?.method ?? "auto", textHash: last?.textHash ?? sha256Hex(consentText(r)) };
    return { ...got[0], quorum: got.slice(1) };
  }
}

/**
 * Merchant side of approvals: the mandate owner's approval, or (company mode) as many distinct verified
 * approvals from listed directors as the matrix requires for this amount. Fail closed.
 */
export async function checkApprovals(
  c: ConsentResult | undefined,
  mandate: Mandate,
  expected: { owner: string; agent: string; orderHash: string; merchant: string; amount: string; asset: string },
  verifier: AccountVerifier,
  checker?: PresentationChecker,
): Promise<{ issues: string[]; auditAnchorTx?: string }> {
  if (!mandate.approvals) return checkApproval(c, expected, verifier, checker);
  if (!c) return { issues: ["approval_required"] };
  const need = requiredApprovals(mandate, BigInt(expected.amount));
  const ok = new Set<string>();
  let auditAnchorTx: string | undefined;
  for (const a of [c, ...(Array.isArray(c.quorum) ? c.quorum : [])].slice(0, 10)) {
    const who = a?.approver;
    if (typeof who !== "string" || !mandate.approvals.approvers.includes(who) || ok.has(who)) continue;
    const r = await checkApproval(a, { ...expected, owner: who }, verifier, checker);
    if (r.issues.length === 0) {
      ok.add(who);
      auditAnchorTx ??= r.auditAnchorTx;
    }
  }
  return ok.size >= need ? { issues: [], auditAnchorTx } : { issues: [`approval_quorum_not_met:${ok.size}/${need}`] };
}
