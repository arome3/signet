import { createInterface } from "node:readline/promises";
import { sha256Hex } from "./canonical.js";
import { formatAmount } from "./mandate.js";
import { signAs, verifySigned } from "./signing.js";
import { approvalContext, checkWalletApproval, orderResource, readRequest } from "./proofs.js";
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
    private readonly opts: { issuers: number[]; statements?: ProofStatement[] },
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
    const presentation = await this.wallet.present(request, {
      title: isRefundRequest(r) ? "Approve a refund request" : "Approve a payment by your agent",
      text,
      card: { kind: isRefundRequest(r) ? "refund" : "payment", merchant: r.merchantName ?? r.merchantBadge, amount: r.amount.toString(), asset: r.asset, summary: r.summary, reasons: r.reasons },
    });
    if (!presentation) return { approved: false, method: "concordium-wallet", textHash, requestAnchorTx };
    return { approved: true, method: "concordium-wallet", textHash, requestAnchorTx, wallet: { request, presentation } };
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
  if (c.ownerSignature) {
    const ok = await verifySigned(verifier, c.ownerSignature, "signet-approval", approvalPayload({ ...expected, textHash: c.textHash }), [expected.owner]);
    return { issues: ok ? [] : ["approval_bad_signature"] };
  }
  if (c.wallet && checker) {
    const r = await checkWalletApproval(c.wallet, { ...expected, textHash: c.textHash }, checker);
    return { issues: r.issues, auditAnchorTx: r.auditAnchorTx };
  }
  return { issues: ["approval_unverifiable"] };
}
