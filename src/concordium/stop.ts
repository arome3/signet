import {
  CcdAmount,
  CIS4Contract,
  ContractName,
  Energy,
  EntrypointName,
  ModuleReference,
  ReceiveName,
  serializeUpdateContractParameters,
  TransactionExpiry,
  TransactionHash,
  type ConcordiumGRPCClient,
} from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { CIS4_TEMPLATE_MODULE } from "../core/credential.js";
import type { LoadedAccount } from "./config.js";
import { contractAddress } from "./credential.js";

/** Status names in the order CIS-4's credentialStatus returns them. */
export const CREDENTIAL_STATUS = ["active", "revoked", "expired", "not_activated"] as const;
export type CredentialStatusName = (typeof CREDENTIAL_STATUS)[number];

const CONTRACT = ContractName.fromString("credential_registry");

/**
 * The owner's Stop switch on Concordium: revoke (Stop) or restore (Resume) the mandate's CIS-4 credential,
 * signed by the registry owner, the mandate's owner. Every update is dry-run first and not sent if the
 * contract would reject it. Returns the finalized transaction hash.
 */
export class ConcordiumStopSwitch {
  constructor(
    private readonly grpc: ConcordiumGRPCClient,
    private readonly owner: LoadedAccount,
    private readonly ref: { registry: string; holderKey: string },
  ) {}

  async status(): Promise<CredentialStatusName> {
    const c = await CIS4Contract.create(this.grpc, contractAddress(this.ref.registry));
    return CREDENTIAL_STATUS[await c.credentialStatus(this.ref.holderKey)] ?? "not_activated";
  }

  async stop(reason = "owner pressed Stop"): Promise<string> {
    const c = await CIS4Contract.create(this.grpc, contractAddress(this.ref.registry));
    const dry = await c.dryRun.revokeCredentialAsIssuer(this.owner.accountAddress, this.ref.holderKey, reason);
    if (dry.tag !== "success") throw new Error("revoke would be rejected (already revoked, or not the issuer)");
    const hash = await c.revokeCredentialAsIssuer(this.owner.signer, { senderAddress: this.owner.accountAddress, energy: Energy.create(10_000) }, this.ref.holderKey, reason);
    await this.grpc.waitForTransactionFinalization(hash, 90_000);
    return TransactionHash.toHexString(hash);
  }

  /** restoreCredential is the template module's own entrypoint (not part of CIS-4): {credential_id, reason}. */
  async resume(reason = "owner resumed"): Promise<string> {
    const schema = await this.grpc.getEmbeddedSchema(ModuleReference.fromHexString(CIS4_TEMPLATE_MODULE));
    if (!schema) throw new Error("template module has no embedded schema");
    const entry = EntrypointName.fromString("restoreCredential");
    const message = serializeUpdateContractParameters(CONTRACT, entry, { credential_id: this.ref.holderKey, reason: { Some: [{ reason }] } }, schema.buffer);
    const address = contractAddress(this.ref.registry);
    const receiveName = ReceiveName.create(CONTRACT, entry);
    const dry = await this.grpc.invokeContract({ contract: address, invoker: this.owner.accountAddress, method: receiveName, parameter: message, energy: Energy.create(10_000) });
    if (dry.tag !== "success") throw new Error("restore would be rejected (not revoked, or not the issuer)");
    const { nonce } = await this.grpc.getNextAccountNonce(this.owner.accountAddress);
    const signed = await Transaction.sign(
      Transaction.updateContract({ amount: CcdAmount.zero(), address, receiveName, message }, Energy.create(10_000))
        .addMetadata({ sender: this.owner.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) })
        .build(),
      this.owner.signer,
    );
    const hash = await this.grpc.sendTransaction(Transaction.finalize(signed));
    await this.grpc.waitForTransactionFinalization(hash, 90_000);
    return TransactionHash.toHexString(hash);
  }
}
