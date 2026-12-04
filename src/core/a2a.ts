import { mandateHash, type Mandate } from "./mandate.js";

/**
 * A2A Agent Card extension `signet-mandate/v1`, beside Concordium's badge extension in
 * `capabilities.extensions[]` (A2A v1.0 AgentExtension: uri, description, required, params). It follows
 * the pattern of Concordium's XDC integration: machine-checkable `verify` steps plus `trustNotes` that
 * state the limits. A breaking change to params gets a new URI (/v2).
 */
export const SIGNET_MANDATE_EXTENSION = "https://signet.arnen.ai/a2a-extensions/signet-mandate/v1";

export function signetMandateExtension(m: Mandate, opts: { chain: string; mandateUrl: string; ap2Url?: string }) {
  return {
    uri: SIGNET_MANDATE_EXTENSION,
    description: "Owner-signed spending mandate, revocable on Concordium (CIS-4 credential)",
    required: false,
    params: {
      mandate: { url: opts.mandateUrl, hash: mandateHash(m), owner: `ccd:${opts.chain}:${m.owner}`, asset: m.asset, perPaymentLimit: m.perPaymentLimit, dailyLimit: m.dailyLimit, validUntil: m.validUntil },
      ...(m.credential ? { credential: { registry: `ccd:${opts.chain}:${m.credential.registry.replace(",", ".")}`, holderKey: m.credential.holderKey } } : {}),
      ...(m.spendFrom ? { spendFrom: m.spendFrom } : {}),
      ...(opts.ap2Url ? { ap2: { vct: "mandate.payment.open.1", url: opts.ap2Url } } : {}),
      verify: [
        "Fetch mandate.url; its canonical hash must equal mandate.hash and the badge's signet.mandate metadata.",
        "The mandate's owner signature must verify against mandate.owner, which must be the badge owner.",
        "credentialStatus(holderKey) in the registry must be Active (0); the registry's instance owner must be mandate.owner.",
        "Each order must carry a holder-key signature over (merchant badge, order hash, session, nonce).",
      ],
      trustNotes: [
        "Status is read live; a revocation takes effect at the next finalized block, so do not cache it.",
        "Limits are enforced by the agent, by every merchant, and on testnet by the agent account's balance (allowance); protocol-level locks replace the allowance when they ship.",
        "With spendFrom, spending is computed from chain (nonce-complete); without it, from the agent's signed statement and the merchant's own records.",
      ],
    },
  };
}

/** Adds (or replaces) the extension in an Agent Card JSON object. */
export function withSignetExtension(card: Record<string, any>, ext: ReturnType<typeof signetMandateExtension>): Record<string, any> {
  const caps = { ...(card.capabilities ?? {}) };
  const exts = (Array.isArray(caps.extensions) ? caps.extensions : []).filter((e: { uri?: string }) => e?.uri !== SIGNET_MANDATE_EXTENSION);
  return { ...card, capabilities: { ...caps, extensions: [...exts, ext] } };
}

/** Concordium's badge extension in an Agent Card (the block its registry tooling writes). */
export const CONCORDIUM_BADGE_EXTENSION = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1";

/** The account (or badge) at the end of a CAIP-style reference: `ccd:<genesis>:<addr>`, `ccd:<genesis>/cis-2:<badge>`. */
const tail = (ref: unknown) => (typeof ref === "string" ? ref.slice(ref.lastIndexOf(":") + 1) : undefined);
const network = (ref: unknown) => (typeof ref === "string" && ref.startsWith("ccd:") ? ref.slice(4).split(/[:/]/)[0] : undefined);

/**
 * What an Agent Card says about its badge must be what the chain says (Concordium's own checklist, Workshop 6:
 * "the owner on the card should be the one on chain"). A matching card hash only proves the owner published these
 * bytes once; it does not stop a card going stale. On 23 Nov 2026 FreshMart's card still named its old payment
 * account after the badge's agentWallet moved on chain, so an A2A client trusting the card would pay the wrong
 * account. Checked: the badge, the owner, the agent wallet (when either side names one), and the network.
 * A card without the badge extension cannot be checked, so it is refused (fail closed).
 */
export function cardBadgeIssues(card: unknown, chain: { badge: string; owner?: string; agentWallet?: string; caip2?: string }): string[] {
  const exts = (card as { capabilities?: { extensions?: unknown } } | null)?.capabilities?.extensions;
  const ext = Array.isArray(exts) ? exts.find((e: { uri?: string }) => e?.uri === CONCORDIUM_BADGE_EXTENSION) : undefined;
  const p = (ext as { params?: Record<string, any> } | undefined)?.params;
  if (!p || typeof p !== "object") return ["card_no_badge_extension"];
  const issues: string[] = [];
  if (tail(p.tokenAddress) !== chain.badge) issues.push("card_badge_mismatch");
  const want = chain.caip2?.replace(/^ccd:/, "");
  if (want && [p.tokenAddress, p.owner?.account, p.agentWallet].some((r) => r !== undefined && network(r) !== want)) issues.push("card_other_network");
  if (!chain.owner || tail(p.owner?.account) !== chain.owner) issues.push("card_owner_mismatch");
  if ((p.agentWallet !== undefined || chain.agentWallet !== undefined) && tail(p.agentWallet) !== chain.agentWallet) issues.push("card_wallet_mismatch");
  return issues;
}

/** Parse card bytes and check them; bytes that are not a JSON card are refused. */
export function cardBytesIssues(bytes: Uint8Array, chain: Parameters<typeof cardBadgeIssues>[1]): string[] {
  try {
    return cardBadgeIssues(JSON.parse(new TextDecoder().decode(bytes)), chain);
  } catch {
    return ["card_not_json"];
  }
}
