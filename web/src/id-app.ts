/**
 * What the Concordium ID app sends back over WalletConnect, made into what Signet checks. Pure functions,
 * no browser globals, so tests import them directly.
 */

/**
 * The presentation JSON inside the ID app's answer. Seen live (5 Dec): the ID app wraps it as
 * `{ verifiablePresentationJson: {...} }`; Concordium's SDK docs name the field `verifiablePresentation`;
 * either may also come as a JSON string.
 */
export function presentationFrom(res: unknown): unknown {
  const v = typeof res === "string" ? JSON.parse(res) : res;
  if (v && typeof v === "object") {
    for (const k of ["verifiablePresentationJson", "verifiablePresentation"]) {
      if (k in v) return presentationFrom((v as Record<string, unknown>)[k]);
    }
    return v;
  }
  throw new Error("The ID app sent no proof");
}

/** An account credential's subject id ends in `:cred:<96 hex>`; an identity-based one (`encidcred`) names no account. */
const ACCOUNT_SUBJECT = /:cred:[0-9a-f]{96}$/i;

/** Whether some credential in the presentation is an account credential (so it can show who approved). */
export function namesAnAccount(presentation: unknown): boolean {
  const vcs = (presentation as { verifiableCredential?: { credentialSubject?: { id?: unknown } }[] } | undefined)?.verifiableCredential;
  return Array.isArray(vcs) && vcs.some((vc) => typeof vc?.credentialSubject?.id === "string" && ACCOUNT_SUBJECT.test(vc.credentialSubject.id));
}

/** Said on the approval card when the ID app answers with an identity-only proof. */
export const IDENTITY_ONLY =
  "The ID app proved you are a verified person, but not that you hold the owner account, so merchants cannot accept it as your approval yet. Approve in your Concordium wallet instead.";
