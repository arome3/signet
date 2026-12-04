import { type Mandate } from "./mandate.js";
import { b64u, compact, decodeDisclosure, discloseElement, jwkToHex, okpJwk, revealArray, sha256b64u, signJws, splitCompact, verifyJws, type Disclosure } from "./sdjwt.js";

/**
 * Signet mandates as AP2 v0.2 open mandates (github.com/google-agentic-commerce/AP2, docs/ap2), and the
 * AP2 verifier rules, so AP2 agents and verifiers can use Signet's mandates and Signet supplies what AP2
 * leaves open: the budget total (core/spendproof.ts computes it from chain).
 *
 * Mapping. AP2's open mandate lets the agent pay without a human inside its constraints, so:
 *  - payment.amount_range.max = the mandate's per-payment limit (above it Signet asks the owner);
 *  - payment.budget.max = the daily limit, and the exported mandate expires at the end of the UTC day
 *    (or the mandate's own expiry, if sooner): one AP2 open mandate per day is exactly Signet's rule;
 *  - payment.allowed_payees = the directory merchants, each selectively disclosable;
 *  - cnf = the agent's CIS-4 holder key, and the issuer is the owner's CIS-4 registry
 *    (did:ccd:<net>:sci:<index>:<subindex>/issuer), whose issuer key anyone can read from chain.
 * Amounts are integer minor units of an ISO 4217 currency; PLT stablecoins map to their currency.
 */
export const VCT = { paymentOpen: "mandate.payment.open.1", payment: "mandate.payment.1", checkoutOpen: "mandate.checkout.open.1" } as const;

export interface Ap2Payee {
  id: string;
  name: string;
  website: string;
}

/** ISO 4217 currency and minor-unit digits for a payment asset. */
export function ap2Currency(asset: string): { currency: string; minorDigits: number } {
  const a = asset.toUpperCase();
  if (["EUDEMO", "EURQ", "EURR", "EUROE", "VEUR3N"].includes(a)) return { currency: "EUR", minorDigits: 2 };
  if (["USDR", "USDC", "USDT", "TUSDC", "TUSDT"].includes(a)) return { currency: "USD", minorDigits: 2 };
  throw new Error(`no ISO 4217 currency for asset ${asset}`);
}

/** Atomic units (token decimals) -> minor units, rounded down (limits never grow in translation). */
export function toMinor(atomic: bigint, tokenDecimals: number, minorDigits: number): number {
  const shift = tokenDecimals - minorDigits;
  const v = shift >= 0 ? atomic / 10n ** BigInt(shift) : atomic * 10n ** BigInt(-shift);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("amount too large for AP2");
  return Number(v);
}

export function issuerDid(network: "testnet" | "mainnet", registry: string): string {
  const [i, s] = registry.split(",");
  return `did:ccd:${network}:sci:${i}:${s}/issuer`;
}

function endOfUtcDay(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000;
}

function issue(open: Record<string, unknown>, extra: Disclosure[], iss: string, iat: number, exp: number, issuerSeed: string): string {
  const d = discloseElement(open);
  const jws = signJws({ typ: "dc+sd-jwt" }, { iss, iat, exp, _sd_alg: "sha-256", delegate_payload: [{ "...": d.digest }] }, issuerSeed);
  return compact(jws, [d, ...extra]);
}

export interface Ap2Export {
  checkout: string;
  payment: string;
  exp: number;
}

/** Issues today's AP2 open checkout and payment mandates for a Signet mandate. */
export function exportAp2(
  m: Mandate,
  opts: { network: "testnet" | "mainnet"; issuerSeed: string; payees: Ap2Payee[]; tokenDecimals?: number; now?: Date },
): Ap2Export {
  if (!m.credential) throw new Error("AP2 export needs the mandate's CIS-4 credential (holder key = cnf, registry = issuer)");
  const now = opts.now ?? new Date();
  const iat = Math.floor(now.getTime() / 1000);
  const exp = Math.min(Math.floor(Date.parse(m.validUntil) / 1000), endOfUtcDay(now));
  const iss = issuerDid(opts.network, m.credential.registry);
  const cnf = { jwk: okpJwk(m.credential.holderKey) };
  const { currency, minorDigits } = ap2Currency(m.asset);
  const minor = (a: string) => toMinor(BigInt(a), opts.tokenDecimals ?? 6, minorDigits);

  const merchants = opts.payees.map((p) => discloseElement(p));
  const checkout = issue(
    { vct: VCT.checkoutOpen, constraints: [{ type: "checkout.allowed_merchants", allowed: merchants.map((d) => ({ "...": d.digest })) }], cnf, iat, exp },
    merchants,
    iss,
    iat,
    exp,
    opts.issuerSeed,
  );
  const payees = opts.payees.map((p) => discloseElement(p));
  const payment = issue(
    {
      vct: VCT.paymentOpen,
      constraints: [
        { type: "payment.amount_range", currency, max: minor(m.perPaymentLimit), min: 0 },
        { type: "payment.allowed_payees", allowed: payees.map((d) => ({ "...": d.digest })) },
        { type: "payment.budget", currency, max: minor(m.dailyLimit) },
        { type: "payment.reference", conditional_transaction_id: sha256b64u(checkout) },
      ],
      cnf,
      iat,
      exp,
    },
    payees,
    iss,
    iat,
    exp,
    opts.issuerSeed,
  );
  return { checkout, payment, exp };
}

/**
 * The agent closes the open payment mandate for one payment: it presents the open mandate with only the
 * payee it pays disclosed, and signs a KB-SD-JWT with its holder key naming payee and amount.
 */
export function closePayment(
  openPayment: string,
  opts: { holderSeed: string; payee: Ap2Payee; amountMinor: number; currency: string; transactionId: string; instrument: { id: string; type: string }; aud: string; nonce: string; now?: Date },
): string {
  const { jws, disclosures } = splitCompact(openPayment);
  const openDisc = disclosures[0];
  const payeeDisc = disclosures.slice(1).filter((d) => (d.value as Ap2Payee)?.id === opts.payee.id);
  if (payeeDisc.length !== 1) throw new Error(`payee ${opts.payee.id} is not in the open mandate`);
  const presented = compact(jws, [openDisc, payeeDisc[0]]);
  const closed = discloseElement({
    vct: VCT.payment,
    transaction_id: opts.transactionId,
    payee: opts.payee,
    payment_amount: { amount: opts.amountMinor, currency: opts.currency },
    payment_instrument: opts.instrument,
  });
  const iat = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const kb = signJws({ typ: "kb+sd-jwt" }, { delegate_payload: [{ "...": closed.digest }], iat, aud: opts.aud, nonce: opts.nonce, sd_hash: sha256b64u(presented), _sd_alg: "sha-256" }, opts.holderSeed);
  return `${presented}~${kb}~${closed.encoded}~`;
}

export interface Ap2Verification {
  ok: boolean;
  errors: string[];
  payee?: Ap2Payee;
  amount?: { amount: number; currency: string };
  /** AP2 receipt reference: hash of the final SD-JWT. */
  reference?: string;
}

/**
 * AP2 verifier rules for a closed payment mandate chain: issuer signature, exactly one disclosed delegate
 * payload per layer, `sd_hash` binding, KB signature by the open mandate's `cnf` key, every constraint
 * (unknown constraints fail), with `spentMinor` (from the spend proof) for the budget.
 */
export function verifyAp2Payment(
  chain: string,
  ctx: {
    issuerKeyHex: string;
    aud: string;
    nonce?: string;
    spentMinor: number;
    checkoutHash?: string;
    /** The transaction being paid (Signet: the order hash); the closed mandate must name exactly it. */
    transactionId?: string;
    now?: Date;
  },
): Ap2Verification {
  const errors: string[] = [];
  try {
    const join = chain.indexOf("~~");
    if (join < 0) return { ok: false, errors: ["invalid_mandate"] };
    const presented = chain.slice(0, join + 1);
    const right = chain.slice(join + 2).split("~");
    if (right.length !== 3 || right[2] !== "") return { ok: false, errors: ["invalid_mandate"] };
    const now = Math.floor((ctx.now ?? new Date()).getTime() / 1000);

    const open = splitCompact(presented);
    const issuer = verifyJws(open.jws, ctx.issuerKeyHex).payload;
    if (typeof issuer.exp !== "number" || issuer.exp < now) errors.push("invalid_credential:expired");
    const byDigest = new Map(open.disclosures.map((d) => [d.digest, d]));
    const delegates = revealArray(issuer.delegate_payload, byDigest);
    if (delegates.length !== 1) return { ok: false, errors: ["invalid_mandate:delegate_count"] };
    const om = delegates[0] as Record<string, any>;
    if (om?.vct !== VCT.paymentOpen) return { ok: false, errors: ["invalid_mandate:vct"] };

    const kb = verifyJws(right[0], jwkToHex(om.cnf?.jwk));
    if (kb.header.typ !== "kb+sd-jwt") errors.push("invalid_mandate:typ");
    if (kb.payload.sd_hash !== sha256b64u(presented)) errors.push("invalid_mandate:sd_hash");
    if (kb.payload.aud !== ctx.aud) errors.push("invalid_mandate:aud");
    if (ctx.nonce !== undefined && kb.payload.nonce !== ctx.nonce) errors.push("invalid_mandate:nonce");
    const closedDisc = decodeDisclosure(right[1]);
    const closedList = revealArray(kb.payload.delegate_payload, new Map([[closedDisc.digest, closedDisc]]));
    if (closedList.length !== 1) return { ok: false, errors: [...errors, "invalid_mandate:delegate_count"] };
    const cm = closedList[0] as Record<string, any>;
    if (cm?.vct !== VCT.payment) return { ok: false, errors: [...errors, "invalid_mandate:vct"] };
    const amount = cm.payment_amount as { amount: number; currency: string };
    const payee = cm.payee as Ap2Payee;
    // An authenticated, non-empty payee id only (arXiv 2609.00060, AP2-17: empty ids fell back to display fields).
    if (typeof payee?.id !== "string" || payee.id.length === 0) errors.push("invalid_mandate:payee_id");
    // Complete terms binding (P1): the closed mandate names the exact transaction being paid.
    if (ctx.transactionId !== undefined && cm.transaction_id !== ctx.transactionId) errors.push("invalid_mandate:transaction_id");
    if (!Number.isInteger(amount?.amount) || amount.amount < 0 || typeof amount.currency !== "string") errors.push("invalid_mandate:amount");

    for (const c of (Array.isArray(om.constraints) ? om.constraints : []) as Record<string, any>[]) {
      switch (c?.type) {
        case "payment.amount_range":
          if (c.currency !== amount.currency || amount.amount > c.max || amount.amount < (c.min ?? 0)) errors.push("unresolved_constraint:payment.amount_range");
          break;
        case "payment.allowed_payees": {
          const allowed = revealArray(c.allowed, byDigest) as Ap2Payee[];
          if (!allowed.some((p) => typeof p?.id === "string" && p.id.length > 0 && p.id === payee?.id)) errors.push("unresolved_constraint:payment.allowed_payees");
          break;
        }
        case "payment.budget":
          if (c.currency !== amount.currency || ctx.spentMinor + amount.amount > Number(c.max)) errors.push("unresolved_constraint:payment.budget");
          break;
        case "payment.reference":
          if (typeof c.conditional_transaction_id !== "string" || (ctx.checkoutHash !== undefined && c.conditional_transaction_id !== ctx.checkoutHash)) errors.push("unresolved_constraint:payment.reference");
          break;
        case "payment.execution_date":
          if ((c.not_before && now < Date.parse(c.not_before) / 1000) || (c.not_after && now > Date.parse(c.not_after) / 1000)) errors.push("unresolved_constraint:payment.execution_date");
          break;
        default:
          errors.push(`unresolved_constraint:${String(c?.type)}`);
      }
    }
    return { ok: errors.length === 0, errors, payee, amount, reference: sha256b64u(chain) };
  } catch (e) {
    return { ok: false, errors: [...errors, `invalid_mandate:${(e as Error).message}`] };
  }
}

export { b64u };
