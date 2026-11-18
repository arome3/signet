import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cSign, verify as cVerify, type JsonWebKey } from "node:crypto";
import { ap2Currency, issuerDid, toMinor, type Ap2Payee } from "./ap2.js";
import { mandateHash, type Mandate } from "./mandate.js";
import { b64u, compact, discloseElement, fromB64u, revealArray, sha256b64u, splitCompact, type Disclosure } from "./sdjwt.js";

/**
 * Signet mandates as Verifiable Intent credentials (github.com/agent-intent/verifiable-intent, draft v0.1,
 * 2026-02-18), autonomous mode, and the VI verifier rules.
 *
 *   L1  issuer -> owner      typ sd+jwt          Signet profile: the owner's Concordium account, its CIS-4 registry
 *                                                as issuer, cnf = the owner's VI key. On a card rail the bank's L1
 *                                                takes this place and L2/L3 below attach to it unchanged.
 *   L2  owner -> agent       typ kb-sd-jwt+kb    open checkout + open payment mandates, each cnf = the agent's VI key
 *   L3a agent -> network     typ kb-sd-jwt       closed payment mandate for one payment (transaction_id = checkout_hash)
 *   L3b agent -> merchant    typ kb-sd-jwt       closed checkout mandate (checkout_jwt = the merchant-signed offer)
 *
 * Mapping (limits never grow in translation):
 *   amount_range.max = the per-payment limit (above it Signet asks the owner, i.e. a fresh immediate-mode L2);
 *   budget.max       = the daily limit, on an L2 that lives exactly 24 h, so any 24 h window is held to one
 *                      day's limit (stricter than Signet's UTC day, never looser);
 *   agent_recurrence = ON_DEMAND from issue to the L2's expiry;
 *   allowed_payees / allowed_merchants = the signed directory's merchants;
 *   reference        = conditional_transaction_id = hash of the checkout mandate disclosure.
 * Signet-only rules (categories, velocity, split purchases, approvals) have no registered VI type, and VI
 * verifiers MUST refuse unknown types in open mandates, so they are not exported: Signet merchants enforce
 * them from the signed mandate, whose hash the L1 carries.
 *
 * ES256 only, as the spec requires (P-256, IEEE P1363 signatures, Node's crypto: no dependency).
 */
export const VI_VCT = {
  l1: "https://signet.arnen.ai/vct/concordium-account.1",
  checkoutOpen: "mandate.checkout.open.1",
  checkout: "mandate.checkout.1",
  paymentOpen: "mandate.payment.open.1",
  payment: "mandate.payment.1",
} as const;
export const VI_TYP = { l1: "sd+jwt", l2: "kb-sd-jwt+kb", l3: "kb-sd-jwt" } as const;

const SKEW = 300;
const L2_SECONDS = 24 * 3600;
const L3_SECONDS = 300;

export type ViPrivateJwk = JsonWebKey & { kid: string };
export type ViPublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string; kid: string };

export function newViKey(kid: string): ViPrivateJwk {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { ...(privateKey.export({ format: "jwk" }) as JsonWebKey), kid };
}
export function viPublic(k: ViPrivateJwk): ViPublicJwk {
  if (k.kty !== "EC" || k.crv !== "P-256" || !k.x || !k.y) throw new Error("VI keys are P-256");
  return { kty: "EC", crv: "P-256", x: k.x, y: k.y, kid: k.kid };
}

/** ES256 compact JWS (exported for interop tests and tools). */
export function es256Sign(header: Record<string, unknown>, payload: Record<string, unknown>, key: ViPrivateJwk): string {
  const input = `${b64u(JSON.stringify({ ...header, alg: "ES256" }))}.${b64u(JSON.stringify(payload))}`;
  const { kid: _kid, ...jwk } = key;
  return `${input}.${b64u(cSign("sha256", Buffer.from(input, "ascii"), { key: createPrivateKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }))}`;
}

function es256Verify(jws: string, key: unknown): { header: Record<string, any>; payload: Record<string, any> } {
  const parts = jws.split(".");
  if (parts.length !== 3 || jws.length > 64 * 1024) throw new Error("not a compact JWS");
  const header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
  if (header.alg !== "ES256") throw new Error("only ES256 is accepted");
  const k = key as { kty?: string; crv?: string; x?: string; y?: string };
  if (k?.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string") throw new Error("key is not a P-256 JWK");
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: k.x, y: k.y }, format: "jwk" });
  const sig = fromB64u(parts[2]);
  if (sig.length !== 64 || !cVerify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"), { key: pub, dsaEncoding: "ieee-p1363" }, sig)) throw new Error("bad signature");
  return { header, payload: JSON.parse(fromB64u(parts[1]).toString("utf8")) };
}

const nonce = () => b64u(randomBytes(16));
const now_ = (d?: Date) => Math.floor((d ?? new Date()).getTime() / 1000);

export interface ViExport {
  /** L1: compact SD-JWT. */
  l1: string;
  /** L2: compact SD-JWT whose disclosures are [checkout open, payment open]. */
  l2: string;
  exp: number;
}

/** Issues the L1 (owner's account) and today's L2 (open checkout + payment mandates) for a Signet mandate. */
export function exportVi(
  m: Mandate,
  o: { network: "testnet" | "mainnet"; issuerKey: ViPrivateJwk; userKey: ViPrivateJwk; agentKey: ViPrivateJwk; payees: Ap2Payee[]; tokenDecimals?: number; now?: Date },
): ViExport {
  if (!m.credential) throw new Error("VI export needs the mandate's CIS-4 credential (the L1 issuer)");
  const iat = now_(o.now);
  const until = Math.floor(Date.parse(m.validUntil) / 1000);
  const l1exp = Math.min(until, iat + 365 * 86400);
  const l1 = compact(
    es256Sign(
      { typ: VI_TYP.l1, kid: o.issuerKey.kid },
      {
        iss: issuerDid(o.network, m.credential.registry),
        sub: m.owner,
        iat,
        exp: l1exp,
        vct: VI_VCT.l1,
        cnf: { jwk: viPublic(o.userKey) },
        concordium: { network: o.network, account: m.owner, agent: m.agent, mandate: mandateHash(m), holderKey: m.credential.holderKey },
        _sd_alg: "sha-256",
        _sd: [],
      },
      o.issuerKey,
    ),
    [],
  );
  const exp = Math.min(l1exp, iat + L2_SECONDS);
  const { currency, minorDigits } = ap2Currency(m.asset);
  const minor = (a: string) => toMinor(BigInt(a), o.tokenDecimals ?? 6, minorDigits);
  const cnf = { jwk: viPublic(o.agentKey) };
  const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
  const parties = o.payees.map((p) => ({ id: p.id, name: p.name, website: p.website }));
  const checkout = discloseElement({ vct: VI_VCT.checkoutOpen, cnf, constraints: [{ type: "mandate.checkout.allowed_merchants", allowed: parties }], prompt_summary: `Signet mandate ${mandateHash(m).slice(0, 16)}` });
  const payment = discloseElement({
    vct: VI_VCT.paymentOpen,
    cnf,
    payment_instrument: { type: "concordium.plt", id: m.asset, description: `${m.asset} on Concordium ${o.network}, sponsored x402 transfer` },
    constraints: [
      { type: "mandate.payment.amount_range", currency, min: 0, max: minor(m.perPaymentLimit) },
      { type: "mandate.payment.allowed_payees", allowed: parties },
      { type: "mandate.payment.budget", currency, max: minor(m.dailyLimit) },
      { type: "mandate.payment.agent_recurrence", frequency: "ON_DEMAND", start_date: day(iat), end_date: day(exp) },
      { type: "mandate.payment.reference", conditional_transaction_id: sha256b64u(checkout.encoded) },
    ],
  });
  const l2 = compact(
    es256Sign(
      { typ: VI_TYP.l2, kid: o.userKey.kid },
      { nonce: nonce(), aud: m.agent, iat, exp, sd_hash: sha256b64u(l1), delegate_payload: [{ "...": checkout.digest }, { "...": payment.digest }], _sd_alg: "sha-256" },
      o.userKey,
    ),
    [checkout, payment],
  );
  return { l1, l2, exp };
}

/** The Signet offer as the implementation-defined checkout_jwt: header, merchant-signed order, signature. */
export function checkoutJwt(offer: { merchant: Ap2Payee; orderHash: string; total: string; asset: string; signature: unknown }): string {
  const { signature, ...body } = offer;
  return `${b64u(JSON.stringify({ alg: "ccd-account", typ: "signet-offer+jwt", kid: offer.merchant.id }))}.${b64u(JSON.stringify(body))}.${b64u(JSON.stringify(signature))}`;
}
const checkoutBody = (jwt: string) => JSON.parse(fromB64u(jwt.split(".")[1] ?? "").toString("utf8")) as { merchant: Ap2Payee; orderHash: string; total: string; asset: string };

const l2Parts = (l2: string) => {
  const { jws, disclosures } = splitCompact(l2);
  const by = (vct: string) => disclosures.find((d) => (d.value as { vct?: string })?.vct === vct);
  return { jws, checkout: by(VI_VCT.checkoutOpen), payment: by(VI_VCT.paymentOpen) };
};

export interface ViPayment {
  /** L3a, for the payment network (Signet: the merchant's facilitator): `<jws>~<closed payment disclosure>~`. */
  l3a: string;
  /** L3b, for the merchant: `<jws>~<closed checkout disclosure>~`. */
  l3b: string;
}

/** The agent closes both open mandates for one payment, signing with its VI key (L2 cnf). */
export function closeVi(
  l2: string,
  o: { agentKey: ViPrivateJwk; checkoutJwt: string; payee: Ap2Payee; amountMinor: number; currency: string; instrument: { type: string; id: string }; network: string; merchantUri: string; now?: Date },
): ViPayment {
  const p = l2Parts(l2);
  if (!p.checkout || !p.payment) throw new Error("L2 lacks an open checkout or payment mandate");
  const iat = now_(o.now);
  const checkoutHash = sha256b64u(o.checkoutJwt);
  const closedCheckout = discloseElement({ vct: VI_VCT.checkout, checkout_jwt: o.checkoutJwt, checkout_hash: checkoutHash });
  const closedPayment = discloseElement({ vct: VI_VCT.payment, payment_instrument: o.instrument, payment_amount: { currency: o.currency, amount: o.amountMinor }, payee: o.payee, transaction_id: checkoutHash });
  const l3 = (aud: string, presented: string, d: Disclosure) =>
    `${es256Sign({ typ: VI_TYP.l3, kid: o.agentKey.kid }, { nonce: nonce(), aud, iat, exp: iat + L3_SECONDS, sd_hash: sha256b64u(presented), delegate_payload: [{ "...": d.digest }], _sd_alg: "sha-256" }, o.agentKey)}~${d.encoded}~`;
  return {
    l3a: l3(o.network, compact(p.jws, [p.payment]), closedPayment),
    l3b: l3(o.merchantUri, compact(p.jws, [p.checkout]), closedCheckout),
  };
}

export interface ViVerification {
  ok: boolean;
  /** Every violation, not only the first (the spec requires all). */
  errors: string[];
  payee?: Ap2Payee;
  amount?: { currency: string; amount: number };
  checkoutHash?: string;
}

/**
 * The VI verifier rules on an autonomous chain (L1, L2, L3a, L3b): ES256 and typ at every layer, the key
 * delegation L1 cnf -> L2 -> L3 (kid matched), sd_hash between layers, expiry with 300 s skew, no cnf in L3,
 * checkout_hash = transaction_id, every registered constraint checked and unknown ones refused, integer
 * minor units. Cumulative spend per mandate pair is `spentMinor` (Signet computes it from chain). Fail closed.
 */
export function verifyVi(
  chain: { l1: string; l2: string; l3a: string; l3b: string },
  ctx: { issuerKey: ViPublicJwk | unknown; networkAud: string; merchantAud: string; agent?: string; spentMinor: number; occurrences?: number; now?: Date },
): ViVerification {
  const errors: string[] = [];
  const t = now_(ctx.now);
  const fail = (e: string) => (errors.push(e), undefined);
  const timeOk = (p: Record<string, any>, layer: string) => {
    if (typeof p.exp !== "number" || p.exp + SKEW < t) fail(`${layer}_expired`);
    if (typeof p.iat !== "number" || p.iat - SKEW > t) fail(`${layer}_iat_in_future`);
  };
  try {
    const l1 = splitCompact(chain.l1);
    const v1 = es256Verify(l1.jws, ctx.issuerKey);
    if (v1.header.typ !== VI_TYP.l1) fail("l1_typ");
    if (v1.payload.vct !== VI_VCT.l1) fail("l1_vct_unrecognized");
    if (v1.payload._sd_alg !== "sha-256") fail("l1_sd_alg");
    timeOk(v1.payload, "l1");

    const l2 = l2Parts(chain.l2);
    const v2 = es256Verify(l2.jws, v1.payload.cnf?.jwk);
    if (v2.header.typ !== VI_TYP.l2) fail("l2_typ");
    if (v2.payload.sd_hash !== sha256b64u(chain.l1)) fail("l2_sd_hash");
    if (typeof v2.payload.nonce !== "string") fail("l2_nonce_missing");
    if (ctx.agent !== undefined && v2.payload.aud !== ctx.agent) fail("l2_aud_not_agent");
    if (v2.payload.exp > v1.payload.exp) fail("l2_outlives_l1");
    timeOk(v2.payload, "l2");
    const digests = new Map([l2.checkout, l2.payment].filter((d): d is Disclosure => !!d).map((d) => [d.digest, d]));
    const revealed = revealArray(v2.payload.delegate_payload, digests);
    if (!l2.checkout || !l2.payment || revealed.length !== 2) return { ok: false, errors: [...errors, "l2_orphaned_mandate"] };
    const co = l2.checkout.value as Record<string, any>;
    const po = l2.payment.value as Record<string, any>;
    for (const [m, n] of [[co, "checkout"], [po, "payment"]] as const) {
      if (!m.cnf?.jwk?.kid) fail(`l2_${n}_cnf_missing`);
      if (!Array.isArray(m.constraints) || m.constraints.length === 0) fail(`l2_${n}_no_constraints`);
    }
    if (JSON.stringify(co.cnf) !== JSON.stringify(po.cnf)) fail("l2_cnf_differs");

    const l3 = (token: string, presented: string, aud: string, vct: string, layer: string) => {
      const [jws, enc, ...rest] = token.split("~");
      if (rest.length !== 1 || rest[0] !== "" || !enc) throw new Error(`${layer}_malformed`);
      const v = es256Verify(jws, co.cnf?.jwk);
      if (v.header.typ !== VI_TYP.l3) fail(`${layer}_typ`);
      if (v.header.kid !== co.cnf?.jwk?.kid) fail(`${layer}_kid_not_delegate`);
      if ("jwk" in v.header) fail(`${layer}_header_jwk`);
      if ("cnf" in v.payload) fail(`${layer}_has_cnf`);
      if (v.payload.aud !== aud) fail(`${layer}_aud`);
      if (typeof v.payload.nonce !== "string" || v.payload.nonce === v2.payload.nonce) fail(`${layer}_nonce`);
      if (v.payload.exp - v.payload.iat > 3600) fail(`${layer}_lifetime`);
      if (v.payload.sd_hash !== sha256b64u(presented)) fail(`${layer}_sd_hash`);
      timeOk(v.payload, layer);
      const d = splitCompact(`x~${enc}~`).disclosures[0];
      const [closed] = revealArray(v.payload.delegate_payload, new Map([[d.digest, d]])) as Record<string, any>[];
      if (closed?.vct !== vct) throw new Error(`${layer}_vct`);
      return closed;
    };
    const pay = l3(chain.l3a, compact(l2.jws, [l2.payment]), ctx.networkAud, VI_VCT.payment, "l3a");
    const chk = l3(chain.l3b, compact(l2.jws, [l2.checkout]), ctx.merchantAud, VI_VCT.checkout, "l3b");
    if (chk.checkout_hash !== sha256b64u(String(chk.checkout_jwt))) fail("checkout_hash_mismatch");
    if (pay.transaction_id !== chk.checkout_hash) fail("transaction_id_not_checkout");
    const amount = pay.payment_amount;
    if (!Number.isSafeInteger(amount?.amount) || amount.amount < 0) fail("amount_not_minor_units");

    const same = (a: Ap2Payee, b: Ap2Payee | undefined) => !!b && (a.id && b.id ? a.id === b.id : a.name === b.name && a.website === b.website);
    let merchant: Ap2Payee | undefined;
    try {
      merchant = checkoutBody(String(chk.checkout_jwt)).merchant;
    } catch {
      fail("checkout_jwt_unreadable");
    }
    const check = (c: Record<string, any>, open: "checkout" | "payment") => {
      switch (c?.type) {
        case "mandate.checkout.allowed_merchants":
          if (!Array.isArray(c.allowed) || !c.allowed.some((a: Ap2Payee) => same(a, merchant))) fail("merchant_not_allowed");
          break;
        case "mandate.checkout.line_items":
          fail("line_items_not_checked"); // Signet never issues it; refuse rather than skip.
          break;
        case "mandate.payment.allowed_payees":
          if (!Array.isArray(c.allowed) || !c.allowed.some((a: Ap2Payee) => same(a, pay.payee))) fail("payee_not_allowed");
          break;
        case "mandate.payment.amount_range":
          if (c.currency !== amount?.currency) fail("amount_currency");
          else if ((typeof c.max === "number" && amount.amount > c.max) || (typeof c.min === "number" && amount.amount < c.min)) fail("amount_out_of_range");
          break;
        case "mandate.payment.budget":
          if (c.currency !== amount?.currency) fail("budget_currency");
          else if (!Number.isSafeInteger(ctx.spentMinor) || ctx.spentMinor + amount.amount > c.max) fail("budget_exceeded");
          break;
        case "mandate.payment.agent_recurrence": {
          const day = new Date(t * 1000).toISOString().slice(0, 10);
          if (day < c.start_date || !(typeof c.end_date === "string") || day > c.end_date) fail("recurrence_out_of_window");
          if (typeof c.max_occurrences === "number" && (ctx.occurrences ?? Infinity) >= c.max_occurrences) fail("recurrence_exhausted");
          break;
        }
        case "mandate.payment.recurrence":
          fail("subscription_setup_not_supported");
          break;
        case "mandate.payment.reference":
          if (c.conditional_transaction_id !== sha256b64u(l2.checkout!.encoded)) fail("reference_not_checkout");
          break;
        default:
          fail(`unknown_constraint:${String(c?.type).slice(0, 60)}`); // open mandates: always a violation
      }
      if (open === "checkout" && String(c?.type).startsWith("mandate.payment.")) fail("payment_constraint_in_checkout");
    };
    for (const c of co.constraints ?? []) check(c, "checkout");
    for (const c of po.constraints ?? []) check(c, "payment");
    return { ok: errors.length === 0, errors, payee: pay.payee, amount, checkoutHash: chk.checkout_hash };
  } catch (e) {
    return { ok: false, errors: [...errors, String((e as Error).message).slice(0, 120)] };
  }
}
