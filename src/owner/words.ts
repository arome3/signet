/** Plain words for Signet's reason codes, as the owner reads them ("because it is …", "refused: …"). */
export const REASON_WORDS: Record<string, string> = {
  per_payment_limit_exceeded: "over the per-payment limit",
  daily_limit_exceeded: "over the daily limit",
  hard_limit_exceeded: "over the hard cap",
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
  mandate_expired: "the mandate has expired",
  asset_not_allowed: "a currency the mandate does not allow",
  spend_proof_incomplete: "the agent's spending could not be fully counted",
  age_proof_not_given: "the age proof was not given",
  owner_declined: "you declined",
};

/** "category_blocked:tobacco" → "a blocked category (tobacco)". Unknown codes fall back to spaced words. */
export function reasonWords(code: string): string {
  const [k, v] = String(code).split(":");
  return (REASON_WORDS[k] ?? k.replace(/_/g, " ")) + (v ? ` (${v})` : "");
}

/** Money as the owner reads it: currency after the amount, always two decimals (22.40 USDR). */
export function money(atomic: bigint | string, decimals: number, asset: string): string {
  const s = BigInt(atomic).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${frac} ${asset}`;
}
