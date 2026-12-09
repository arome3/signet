import { hashOf } from "./canonical.js";
import type { AtomicStatement, AttributeProof, AttributeProver, CheckedPresentation, PresentationChecker, PresentationWallet, ProofSpec, ProofStatement, ProvenSubject } from "./types.js";

/**
 * Signet's use of Concordium verifiable presentations (Verify & Access V1), independent of transport:
 *
 *  - owner approval: the request's context string is the hash of exactly one approval (agent, order,
 *    merchant, amount, asset, text), its resource is the order; the owner's wallet proves from an
 *    account credential, so the merchant can check the approver IS the mandate owner;
 *  - Verify & Pay: the merchant's age request is bound to the order and asks for the age range only;
 *    the buyer refuses to forward requests that ask for more (data minimisation);
 *  - company proof: the merchant's account credential, issued by a business IdP, reveals legalName and
 *    legalCountry, so "business" means a verified company and not just "some IdP 4 account".
 *
 * Request/presentation JSON follows @concordium/web-sdk VerificationRequestV1.JSON and
 * VerifiablePresentationV1.JSON. The mock world produces the same shapes.
 */

export const MIN_DATE = "18000101";
export const MAX_DATE = "99990101";

/** YYYYMMDD of `now` minus `years`, plus `days` (as @concordium/web-sdk getPastDate, but with an explicit clock). */
export function pastDate(years: number, days = 0, now = new Date()): string {
  const d = new Date(now.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear() - years}`.padStart(4, "0") + `${d.getUTCMonth() + 1}`.padStart(2, "0") + `${d.getUTCDate()}`.padStart(2, "0");
}

/** Concordium statements for a spec, exactly as the SDK's builder writes them (ranges are [lower, upper)). */
export function atomicStatements(statements: ProofStatement[], now = new Date()): AtomicStatement[] {
  return statements.map((s): AtomicStatement => {
    switch (s.type) {
      case "age_over":
        if (!Number.isInteger(s.years) || s.years < 0 || s.years > 150) throw new Error(`bad age threshold ${s.years}`);
        return { type: "AttributeInRange", attributeTag: "dob", lower: MIN_DATE, upper: pastDate(s.years, 1, now) };
      case "valid_id":
        return { type: "AttributeInRange", attributeTag: "idDocExpiresAt", lower: pastDate(0, 0, now), upper: MAX_DATE };
      case "reveal":
        return { type: "RevealAttribute", attributeTag: s.attribute };
    }
  });
}

export const orderResource = (orderHash: string) => `signet:order:${orderHash}`;

/** The approval a wallet proof stands for. Same fields as the signed approval (core/consent approvalPayload). */
export function approvalContext(a: { agent: string; orderHash: string; merchant: string; amount: bigint | string; asset: string; textHash: string }): string {
  return "signet-approve:v1:" + hashOf({ agent: a.agent, orderHash: a.orderHash, merchant: a.merchant, amount: a.amount.toString(), asset: a.asset, textHash: a.textHash });
}

/** The same approval, confirmed by a verified person (identity credential, ID app): a separate context, so neither proof can stand in for the other. */
export const personContext = (a: Parameters<typeof approvalContext>[0]) => approvalContext(a).replace(/^signet-approve:v1:/, "signet-person:v1:");

export const ageContext = (threshold: number, orderHash: string) => `signet-age:v1:${threshold}:${orderHash}`;
export const companyContext = (badge: string) => `signet-company:v1:${badge}`;

// ---- reading request JSON (untrusted: every field is checked) ---------------------------------------

export interface RequestView {
  resourceId?: string;
  contextString?: string;
  nonce?: string;
  anchorTx?: string;
  claims: { source: string[]; statements: AtomicStatement[]; issuers: string[] }[];
}

const MAX_CLAIMS = 8;
const MAX_STATEMENTS = 16;

export function readRequest(request: unknown): RequestView | undefined {
  if (!request || typeof request !== "object") return undefined;
  const r = request as { context?: { given?: unknown }; subjectClaims?: unknown; transactionRef?: unknown };
  const given = Array.isArray(r.context?.given) ? (r.context!.given as { label?: unknown; context?: unknown }[]) : undefined;
  if (!given || given.length > 8 || !Array.isArray(r.subjectClaims) || r.subjectClaims.length > MAX_CLAIMS) return undefined;
  const ctx = (label: string) => {
    const hits = given.filter((g) => g?.label === label);
    return hits.length === 1 && typeof hits[0].context === "string" ? hits[0].context : undefined;
  };
  const claims: RequestView["claims"] = [];
  for (const c of r.subjectClaims as { source?: unknown; statements?: unknown; issuers?: unknown }[]) {
    if (!c || !Array.isArray(c.source) || !Array.isArray(c.statements) || !Array.isArray(c.issuers)) return undefined;
    if (c.statements.length > MAX_STATEMENTS || c.issuers.length > 32) return undefined;
    claims.push({ source: c.source.map(String), statements: c.statements as AtomicStatement[], issuers: c.issuers.map(String) });
  }
  return { resourceId: ctx("ResourceID"), contextString: ctx("ContextString"), nonce: ctx("Nonce"), anchorTx: typeof r.transactionRef === "string" ? r.transactionRef : undefined, claims };
}

/** IdP index from did:ccd:<net>:idp:<n>. */
export function issuerIndex(did: string): number | undefined {
  const m = /^did:ccd:[a-z]+:idp:(\d{1,5})$/.exec(did);
  return m ? Number(m[1]) : undefined;
}

/** True when the statements prove an age of at least `years` on `now` (dob in [lower, upper) with upper <= now - years + 1 day). */
export function provesAgeAtLeast(statements: AtomicStatement[], years: number, now = new Date()): boolean {
  return statements.some((s) => s.type === "AttributeInRange" && s.attributeTag === "dob" && typeof s.upper === "string" && /^\d{8}$/.test(s.upper) && s.upper <= pastDate(years, 1, now));
}

export function revealed(statements: AtomicStatement[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of statements) if (s.type === "AttributeValue" && typeof s.attributeValue === "string") out[s.attributeTag] = s.attributeValue;
  return out;
}

/** Only account credentials can be tied to an account (an identity credential is anonymous by design). */
function accountBound(v: RequestView): boolean {
  return v.claims.length > 0 && v.claims.every((c) => c.source.length === 1 && c.source[0] === "accountCredential");
}

async function checked(checker: PresentationChecker, request: unknown, presentation: unknown, info: Record<string, unknown>): Promise<CheckedPresentation> {
  try {
    return await checker.check(request, presentation, info);
  } catch (e) {
    return { ok: false, error: (e as Error).message, subjects: [] };
  }
}

// ---- owner approval -------------------------------------------------------------------------------

export interface WalletApprovalCheck {
  issues: string[];
  auditAnchorTx?: string;
  subject?: ProvenSubject;
}

/** Merchant side: is this wallet presentation the mandate owner approving exactly this order? */
export async function checkWalletApproval(
  wallet: { request: unknown; presentation: unknown },
  expected: { owner: string; agent: string; orderHash: string; merchant: string; amount: string; asset: string; textHash: string },
  checker: PresentationChecker,
): Promise<WalletApprovalCheck> {
  const v = readRequest(wallet.request);
  if (!v) return { issues: ["approval_request_malformed"] };
  if (v.resourceId !== orderResource(expected.orderHash) || v.contextString !== approvalContext(expected)) return { issues: ["approval_context_mismatch"] };
  if (!accountBound(v)) return { issues: ["approval_not_account_bound"] };
  const r = await checked(checker, wallet.request, wallet.presentation, { app: "signet", kind: "approval", order: expected.orderHash });
  if (!r.ok) return { issues: ["approval_proof_invalid"] };
  const subject = r.subjects.find((s) => s.account === expected.owner);
  if (!subject) return { issues: ["approval_not_by_owner"], auditAnchorTx: r.auditAnchorTx };
  return { issues: [], auditAnchorTx: r.auditAnchorTx, subject };
}

/**
 * Strong approvals: when a payment is a strong case (see core/consent strongCase), the owner's wallet
 * approval is joined by a second proof from the ID app: "a person with a valid identity approved exactly
 * this". It names no account (the ID app answers with identity credentials only, Concordium 7 Dec), so it
 * never replaces the owner's approval; it adds a verified human to it.
 */
export function personSpec(a: Parameters<typeof approvalContext>[0], issuers: number[]): ProofSpec {
  return { resourceId: orderResource(a.orderHash), contextString: personContext(a), issuers, statements: [{ type: "valid_id" }], source: "identity", info: { app: "signet", kind: "person", order: a.orderHash } };
}

/** Is this presentation a verified person (trusted issuer, valid ID) confirming exactly this approval? */
export async function checkPersonApproval(
  person: { request: unknown; presentation: unknown },
  expected: Parameters<typeof approvalContext>[0],
  checker: PresentationChecker,
): Promise<{ issues: string[]; auditAnchorTx?: string; issuer?: number }> {
  const v = readRequest(person.request);
  if (!v) return { issues: ["person_request_malformed"] };
  if (v.resourceId !== orderResource(expected.orderHash) || v.contextString !== personContext(expected)) return { issues: ["person_context_mismatch"] };
  if (!v.anchorTx) return { issues: ["person_request_not_anchored"] };
  const r = await checked(checker, person.request, person.presentation, { app: "signet", kind: "person", order: expected.orderHash });
  if (!r.ok) return { issues: ["person_proof_invalid"] };
  const accepted = new Set(v.claims.flatMap((c) => c.issuers.map(issuerIndex)));
  const s = r.subjects.find((x) => accepted.has(x.issuer));
  if (!s) return { issues: ["person_issuer_not_accepted"], auditAnchorTx: r.auditAnchorTx };
  return { issues: [], auditAnchorTx: r.auditAnchorTx, issuer: s.issuer };
}

// ---- Verify & Pay (age) ---------------------------------------------------------------------------

/** The merchant's age request for one order: the age range, from an account credential, nothing else. */
export function ageSpec(threshold: number, orderHash: string, issuers: number[]): ProofSpec {
  return { resourceId: orderResource(orderHash), contextString: ageContext(threshold, orderHash), issuers, statements: [{ type: "age_over", years: threshold }], info: { app: "signet", kind: "age_over", threshold } };
}

/**
 * Buyer side, before the request reaches the owner's wallet: it must be bound to this order and ask
 * for an age range only. A merchant that also asks for name, nationality or anything else is refused.
 */
export function checkAgeRequest(request: unknown, orderHash: string, threshold: number): string[] {
  const v = readRequest(request);
  if (!v) return ["age_request_malformed"];
  const issues: string[] = [];
  if (v.resourceId !== orderResource(orderHash) || v.contextString !== ageContext(threshold, orderHash)) issues.push("age_request_not_bound_to_order");
  if (!accountBound(v)) issues.push("age_request_not_account_bound");
  const stmts = v.claims.flatMap((c) => c.statements);
  if (stmts.length !== v.claims.length || !stmts.every((s) => s?.type === "AttributeInRange" && s.attributeTag === "dob")) issues.push("age_request_overreach");
  else if (!provesAgeAtLeast(stmts, threshold)) issues.push("age_request_wrong_threshold");
  // Asking an older age than the goods need would reveal more than necessary.
  else if (provesAgeAtLeast(stmts, threshold + 1)) issues.push("age_request_overreach");
  return issues;
}

/** Merchant side: the presentation proves age >= threshold for one of the accounts accountable for the buyer. */
export async function checkAgePresentation(
  request: unknown,
  presentation: unknown,
  expected: { threshold: number; orderHash: string; accounts: (string | undefined)[] },
  checker: PresentationChecker,
): Promise<{ ok: boolean; issues: string[]; auditAnchorTx?: string; subject?: string }> {
  const v = readRequest(request);
  if (!v || v.resourceId !== orderResource(expected.orderHash)) return { ok: false, issues: ["age_request_mismatch"] };
  const r = await checked(checker, request, presentation, { app: "signet", kind: "age_over", order: expected.orderHash });
  if (!r.ok) return { ok: false, issues: ["age_proof_invalid"] };
  const accounts = expected.accounts.filter((a): a is string => !!a);
  const s = r.subjects.find((x) => x.account && accounts.includes(x.account) && provesAgeAtLeast(x.statements, expected.threshold));
  if (!s) return { ok: false, issues: ["age_proof_not_by_accountable_party"], auditAnchorTx: r.auditAnchorTx };
  return { ok: true, issues: [], auditAnchorTx: r.auditAnchorTx, subject: s.account };
}

// ---- company proof (merchant) ---------------------------------------------------------------------

export interface CompanyProof {
  v: 1;
  badge: string;
  request: unknown;
  presentation: unknown;
}

export const COMPANY_ATTRIBUTES = ["legalName", "legalCountry"] as const;

export function companySpec(badge: string, domain: string, issuers: number[]): ProofSpec {
  return { resourceId: `signet:merchant:${domain}`, contextString: companyContext(badge), issuers, statements: COMPANY_ATTRIBUTES.map((attribute) => ({ type: "reveal" as const, attribute })), info: { app: "signet", kind: "company", badge } };
}

export interface CompanyVerdict {
  ok: boolean;
  issues: string[];
  legalName?: string;
  legalCountry?: string;
  issuer?: number;
}

/**
 * Buyer side: the merchant's badge owner (or agentWallet) proved, from a credential issued by a business
 * identity provider, its legal name and country. Public facts about a company, so no session binding is
 * needed beyond the badge in the context string.
 */
export async function checkCompanyProof(
  p: CompanyProof | undefined,
  expected: { badge: string; accounts: (string | undefined)[]; businessIssuers: number[] },
  checker: PresentationChecker,
): Promise<CompanyVerdict> {
  if (!p || p.v !== 1) return { ok: false, issues: ["company_proof_missing"] };
  if (p.badge !== expected.badge) return { ok: false, issues: ["company_proof_other_badge"] };
  const v = readRequest(p.request);
  if (!v || v.contextString !== companyContext(expected.badge) || !accountBound(v)) return { ok: false, issues: ["company_proof_request_mismatch"] };
  const r = await checked(checker, p.request, p.presentation, { app: "signet", kind: "company", badge: expected.badge });
  if (!r.ok) return { ok: false, issues: ["company_proof_invalid"] };
  const accounts = expected.accounts.filter((a): a is string => !!a);
  const s = r.subjects.find((x) => x.account && accounts.includes(x.account));
  if (!s) return { ok: false, issues: ["company_proof_not_by_merchant"] };
  if (!expected.businessIssuers.includes(s.issuer)) return { ok: false, issues: ["company_proof_issuer_not_business"], issuer: s.issuer };
  const vals = revealed(s.statements);
  if (!vals.legalName || !vals.legalCountry) return { ok: false, issues: ["company_attributes_missing"], issuer: s.issuer };
  return { ok: true, issues: [], legalName: vals.legalName, legalCountry: vals.legalCountry, issuer: s.issuer };
}

/**
 * Buyer side of Verify & Pay: forwards the merchant's anchored age request to the owner's wallet
 * (the buyer agent has already checked it with checkAgeRequest). The proof is about `subject`.
 */
export class WalletAttributeProver implements AttributeProver {
  constructor(
    private readonly wallet: PresentationWallet,
    private readonly subject: string,
    private readonly describe: (threshold: number) => string = (t) => `A merchant asks your agent to prove you are at least ${t}. Only that fact is proven; nothing else is revealed.`,
  ) {}

  async prove(kind: "age_over", threshold: number, _challenge: string, request?: unknown): Promise<AttributeProof> {
    if (!request) throw new Error("age proof needs the merchant's anchored request");
    const presentation = await this.wallet.present(request, { title: `Prove you are ${threshold}+`, text: this.describe(threshold), card: { kind: "age", summary: `Prove you are at least ${threshold}. Only that fact is shared; your birth date stays private.`, reasons: [`age_over:${threshold}`] } });
    if (!presentation) throw new Error("owner declined the age proof");
    return { kind, threshold, subject: this.subject, proof: presentation };
  }
}
