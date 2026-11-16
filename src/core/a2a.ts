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
