import { AccountAddress, CredentialRegistrationId, TransactionHash, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { IdentityProviderDID } from "@concordium/web-sdk/web3-id";
import { VerifiablePresentationV1, VerificationAuditRecordV1, VerificationRequestV1 } from "@concordium/web-sdk/wasm";
import { randomBytes } from "node:crypto";
import { randomHex } from "../core/canonical.js";
import { issuerIndex, MAX_DATE, pastDate } from "../core/proofs.js";
import type { AtomicStatement, CheckedPresentation, PresentationChecker, ProofRequester, ProofSpec } from "../core/types.js";
import { sendRegisterData } from "./anchor.js";
import type { LiveConfig, LoadedAccount } from "./config.js";

/**
 * Verify & Access V1 on Concordium, behind Signet's ProofRequester / PresentationChecker:
 *
 *   requester: VerificationRequestV1.createAndAnchor -> CCDVRA anchor (context: nonce, connection,
 *              resource = the order, context string = what is approved), account-credential claims
 *              (identity-credential claims for the verified-person step of a strong approval)
 *   wallet:    Browser Wallet requestVerifiablePresentationV1 / ID App -> VerifiablePresentationV1
 *   checker:   VerificationAuditRecordV1.createChecked (context, ZK proofs, credential status, request
 *              anchor, claims vs request), then each account credential is resolved to its account on
 *              chain; with an audit account, the record is anchored as CCDVAA.
 */
const network = (cfg: LiveConfig) => (cfg.network === "mainnet" ? "Mainnet" : "Testnet");

export class ConcordiumProofRequester implements ProofRequester {
  constructor(
    private readonly cfg: LiveConfig,
    private readonly grpc: ConcordiumGRPCClient,
    /** Pays the CCDVRA anchor. */
    private readonly anchorAccount: LoadedAccount,
  ) {}

  async create(spec: ProofSpec): Promise<unknown> {
    const net = network(this.cfg);
    const ctx = VerificationRequestV1.createSimpleContext(randomBytes(32), randomHex(8), spec.resourceId, spec.contextString);
    const issuers = spec.issuers.map((i) => new IdentityProviderDID(net, i));
    const statements = (b: Parameters<Parameters<ReturnType<typeof VerificationRequestV1.claimsBuilder>["addAccountClaims"]>[1]>[0]) => {
      for (const s of spec.statements) {
        if (s.type === "age_over") b.addMinimumAge(s.years);
        else if (s.type === "valid_id") b.addRange("idDocExpiresAt" as never, pastDate(0), MAX_DATE);
        else b.revealAttribute(s.attribute as never);
      }
    };
    // Account claims name the account (owner approvals, age); identity claims are what the ID app answers.
    const builder = VerificationRequestV1.claimsBuilder();
    const claims = (spec.source === "identity" ? builder.addIdentityClaims(issuers, statements) : builder.addAccountClaims(issuers, statements)).getClaims();
    // What VerificationRequestV1.createAndAnchor does, with the anchor sent the way Signet sends every
    // transaction: a key in ccd-signer is shown the RegisterData itself before it signs (the SDK's helper
    // signs a digest only, which ccd-signer is right to refuse).
    const context = VerificationRequestV1.createContext({ given: ctx.given, requested: ctx.requested });
    const anchor = VerificationRequestV1.createAnchor(context, claims, spec.info);
    const tx = await sendRegisterData(this.grpc, this.anchorAccount, anchor, 60);
    return VerificationRequestV1.create(context, claims, tx).toJSON();
  }
}

export class ConcordiumPresentationChecker implements PresentationChecker {
  constructor(
    private readonly cfg: LiveConfig,
    private readonly grpc: ConcordiumGRPCClient,
    /** If set, each successful check is anchored as a CCDVAA audit record from this account. */
    private readonly auditAccount?: LoadedAccount,
  ) {}

  async check(request: unknown, presentation: unknown, info?: Record<string, unknown>): Promise<CheckedPresentation> {
    const net = network(this.cfg);
    let req: VerificationRequestV1.Type;
    let pres: VerifiablePresentationV1.Type;
    try {
      req = VerificationRequestV1.fromJSON(request as VerificationRequestV1.JSON);
      pres = VerifiablePresentationV1.fromJSON(presentation as VerifiablePresentationV1.JSON);
    } catch (e) {
      console.error(`[signet] presentation unreadable: ${(e as Error).message}`);
      return { ok: false, error: `unreadable: ${(e as Error).message}`, subjects: [] };
    }
    const id = "signet-" + randomHex(8);
    let auditAnchorTx: string | undefined;
    if (this.auditAccount) {
      const r = await VerificationAuditRecordV1.createAndAnchor(id, req, pres, this.grpc, { metadata: { sender: this.auditAccount.accountAddress, signer: this.auditAccount.signer }, info }, { network: net });
      if (r.type !== "success") return (console.error(`[signet] presentation check failed: ${r.error.message}`), { ok: false, error: r.error.message, subjects: [] });
      auditAnchorTx = TransactionHash.toHexString(r.result.anchorTransactionRef);
    } else {
      const r = await VerificationAuditRecordV1.createChecked(id, req, pres, this.grpc, net);
      if (r.type !== "success") return (console.error(`[signet] presentation check failed: ${r.error.message}`), { ok: false, error: r.error.message, subjects: [] });
    }
    // Proofs are valid for this request. Map each account credential to the account that holds it.
    const subjects: CheckedPresentation["subjects"] = [];
    for (const vc of pres.verifiableCredential) {
      const issuer = issuerIndex(vc.issuer);
      if (issuer === undefined) return { ok: false, error: `unknown issuer ${vc.issuer}`, subjects: [] };
      const statements = vc.credentialSubject.statement as unknown as AtomicStatement[];
      const m = /:cred:([0-9a-f]{96})$/.exec(vc.credentialSubject.id);
      if (!m) {
        subjects.push({ issuer, statements }); // identity credential: anonymous by design
        continue;
      }
      const acc = await this.grpc.getAccountInfo(CredentialRegistrationId.fromHexString(m[1]));
      subjects.push({ account: AccountAddress.toBase58(acc.accountAddress), issuer, statements });
    }
    return { ok: true, subjects, auditAnchorTx };
  }
}
