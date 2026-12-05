import { describe, expect, it } from "vitest";
import { IDENTITY_ONLY, namesAnAccount, presentationFrom } from "../web/src/id-app.js";

/**
 * Seen live (5 Dec): the Concordium ID app answers request_verifiable_presentation_v1 with
 * { verifiablePresentationJson: {...} }, and the credential inside is identity-based (did:ccd:testnet:encidcred:…),
 * which names no account. Merchants require the mandate owner's account, so such a proof cannot approve a payment.
 */
const vp = (subject: string) => ({ type: ["VerifiablePresentation"], verifiableCredential: [{ issuer: "did:ccd:testnet:idp:0", credentialSubject: { id: subject, statement: [] } }] });
const account = vp(`did:ccd:testnet:cred:${"ab".repeat(48)}`);
const identity = vp(`did:ccd:testnet:encidcred:${"cd".repeat(60)}`);

describe("the ID app's answer", () => {
  it("unwraps the ID app's verifiablePresentationJson, the SDK docs' verifiablePresentation, and JSON strings", () => {
    expect(presentationFrom({ verifiablePresentationJson: account })).toEqual(account);
    expect(presentationFrom({ verifiablePresentationJson: JSON.stringify(account) })).toEqual(account);
    expect(presentationFrom({ verifiablePresentation: account })).toEqual(account);
    expect(presentationFrom(JSON.stringify(account))).toEqual(account);
    expect(() => presentationFrom(null)).toThrow("no proof");
  });

  it("tells an account credential (can show who approved) from an identity-only one (cannot)", () => {
    expect(namesAnAccount(account)).toBe(true);
    expect(namesAnAccount(identity)).toBe(false);
    expect(namesAnAccount({})).toBe(false);
    expect(IDENTITY_ONLY).toMatch(/Concordium wallet/);
  });
});
