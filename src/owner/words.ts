/** Plain words for Signet's reason codes, as the owner reads them ("because it is …", "refused: …"). */
export const REASON_WORDS: Record<string, string> = {
  per_payment_limit_exceeded: "over your one-payment limit",
  daily_limit_exceeded: "over your daily limit",
  hard_limit_exceeded: "over your total limit, which no approval can lift",
  velocity_limit_exceeded: "too many payments this hour",
  category_blocked: "a blocked category",
  category_needs_consent: "a category you asked to approve",
  category_not_preapproved: "a category not pre-approved",
  credential_revoked: "you pressed Stop",
  credential_unverifiable: "your Stop switch could not be checked",
  delivery_shortfall: "the delivery was short",
  merchant_not_verified: "the merchant is not verified",
  merchant_not_business: "the merchant is not a verified business",
  merchant_not_allowlisted: "the merchant is not on your list",
  card_hash_mismatch: "its Agent Card does not match its badge",
  merchant_not_listed: "it is not in the signed merchant directory",
  offer_signed_artifact_missing: "its offer was not signed",
  price_mismatch: "the price differs from its listing",
  log_unwitnessed: "its log is not witnessed",
  log_split_view: "it showed two different histories",
  mandate_expired: "your rules have expired",
  asset_not_allowed: "a currency your rules do not allow",
  spend_proof_incomplete: "the agent's spending could not be fully counted",
  age_proof_not_given: "the age proof was not given",
  owner_declined: "you declined",
  bond_missing: "no bond was found",
  bond_unverifiable: "the bond could not be read from chain",
  bond_not_merchants: "the bond is not the merchant's",
  bond_wrong_token: "the bond is in another currency",
  bond_wrong_recipient: "the bond does not pay you",
  bond_too_small: "the bond is smaller than what you paid",
  bond_expires_too_soon: "the bond ends before appeals do",
  bond_other_order: "the bond is for another order",
  bond_arbiter_cannot_pay: "the arbiter cannot pay from it",
  bond_merchant_can_withdraw: "the merchant can take it back",
  bond_unknown_grantee: "someone else controls it",
  approval_quorum_not_met: "not enough directors approved",
  asset_insufficient_funds: "its wallet does not have enough money for it",
  asset_paused: "the currency is paused by its issuer",
  asset_unverifiable: "its wallet balance could not be read from Concordium just then",
  payment_not_signed: "the payment could not be signed",
  payment_outcome_unknown: "the shop did not confirm the payment, so it may have been paid",
  approval_timeout: "you did not answer in time",
  registry_read_failed: "Concordium could not be read just then (try again in a minute)",
  registry_unreachable: "Concordium could not be read just then (try again in a minute)",
  spend_proof_unverifiable: "its past spending could not be read from Concordium just then",
  payment_invalid: "the shop could not check the payment",
  payto_not_bound_to_badge: "it asked to be paid to an account its badge does not name",
  account_not_bound_to_badge: "it could not prove it controls the badge it showed",
  bad_signature: "its proof was not signed by the badge's account",
  endpoint_not_listed: "its web address is not the one in the signed merchant directory",
  endpoint_not_on_domain: "its web address is not on its verified domain",
  log_unavailable: "its receipt log could not be read",
  mandate_owner_not_badge_owner: "your rules were signed by an account that does not own the badge",
  mandate_not_published: "your rules were not published on Concordium",
};

/** Category reasons read best with the category first: "tobacco, which you blocked". */
export const CATEGORY_WORDS: Record<string, string> = {
  category_blocked: "which you blocked",
  category_needs_consent: "which you asked to approve",
  category_not_preapproved: "which is not pre-approved",
};

/** Codes that say less than another code in the same list ("not verified" is implied by "not a verified business"). */
export const IMPLIED_BY: Record<string, string> = { merchant_not_verified: "merchant_not_business" };

/** "category_blocked:tobacco" → "tobacco, which you blocked". Unknown codes fall back to spaced words. */
export function reasonWords(code: string): string {
  const [k, v] = String(code).split(":");
  if (v && CATEGORY_WORDS[k]) return `${v}, ${CATEGORY_WORDS[k]}`;
  return (REASON_WORDS[k] ?? k.replace(/_/g, " ")) + (v ? ` (${v})` : "");
}

/** A list of reasons in plain words, without repeats or reasons another one already says. */
export function reasonList(codes: readonly unknown[], sep = ", "): string {
  const all = [...new Set(codes.map(String))];
  const keys = new Set(all.map((c) => c.split(":")[0]));
  return all.filter((c) => !(IMPLIED_BY[c.split(":")[0]] && keys.has(IMPLIED_BY[c.split(":")[0]]))).map(reasonWords).join(sep);
}

/** Money as the owner reads it: currency after the amount, always two decimals (22.40 USDR). */
export function money(atomic: bigint | string, decimals: number, asset: string): string {
  const s = BigInt(atomic).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${frac} ${asset}`;
}
