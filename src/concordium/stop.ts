import {
  AccountAddress,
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
import type { AccountSigner } from "@concordium/web-sdk";
import { contractAddress } from "./credential.js";

/** Status names in the order CIS-4's credentialStatus returns them. */
export const CREDENTIAL_STATUS = ["active", "revoked", "expired", "not_activated"] as const;
export type CredentialStatusName = (typeof CREDENTIAL_STATUS)[number];

const CONTRACT = ContractName.fromString("credential_registry");
const ENERGY = 10_000n;

/**
 * Everything the owner's wallet needs to sign Stop or Resume itself: the contract update, its JSON
 * parameter and the contract's schema (so the wallet can show what is being signed). Already dry-run.
 */
export interface WalletTxPlan {
  kind: "stop" | "resume";
  sender: string;
  contract: { index: string; subindex: string };
  receiveName: string;
  parameters: unknown;
  /** Base64 of the module's embedded schema. */
  schema: string;
  energy: string;
}

/**
 * The owner's Stop switch on Concordium: revoke (Stop) or restore (Resume) the mandate's CIS-4 credential.
 * Only the registry owner (the mandate's owner) may do either. Two ways to sign:
 *  - in the owner's own wallet: `plan()` dry-runs and describes the update, the wallet signs and sends it,
 *    and `settle()` waits for it on chain (no owner key on this machine);
 *  - with an owner key on this machine (`stop()` / `resume()`), for scripts and the CLI.
 */
export class ConcordiumStopSwitch {
  constructor(
    private readonly grpc: ConcordiumGRPCClient,
    private readonly owner: string,
    private readonly ref: { registry: string; holderKey: string },
    private readonly signer?: AccountSigner,
  ) {}

  async status(): Promise<CredentialStatusName> {
    const c = await CIS4Contract.create(this.grpc, contractAddress(this.ref.registry));
    return CREDENTIAL_STATUS[await c.credentialStatus(this.ref.holderKey)] ?? "not_activated";
  }

  private call(kind: "stop" | "resume", reason: string) {
    const entry = EntrypointName.fromString(kind === "stop" ? "revokeCredentialIssuer" : "restoreCredential");
    // revokeCredentialIssuer is CIS-4; restoreCredential is the template module's own: {credential_id, reason}.
    const parameters =
      kind === "stop"
        ? { credential_id: this.ref.holderKey, reason: { Some: [{ reason }] }, auxiliary_data: [] }
        : { credential_id: this.ref.holderKey, reason: { Some: [{ reason }] } };
    return { entry, parameters, address: contractAddress(this.ref.registry), receiveName: ReceiveName.create(CONTRACT, entry) };
  }

  private async schema() {
    const s = await this.grpc.getEmbeddedSchema(ModuleReference.fromHexString(CIS4_TEMPLATE_MODULE));
    if (!s) throw new Error("template module has no embedded schema");
    return s.buffer;
  }

  /** Dry-runs the update as the owner; throws if the contract would reject it (fail closed). */
  async plan(kind: "stop" | "resume", reason = kind === "stop" ? "owner pressed Stop" : "owner resumed"): Promise<WalletTxPlan> {
    const { entry, parameters, address, receiveName } = this.call(kind, reason);
    const schema = await this.schema();
    const message = serializeUpdateContractParameters(CONTRACT, entry, parameters, schema);
    const dry = await this.grpc.invokeContract({ contract: address, invoker: AccountAddress.fromBase58(this.owner), method: receiveName, parameter: message, energy: Energy.create(ENERGY) });
    if (dry.tag !== "success") throw new Error(kind === "stop" ? "Stop would be rejected (already stopped, or not the issuer)" : "Resume would be rejected (not stopped, or not the issuer)");
    return {
      kind,
      sender: this.owner,
      contract: { index: address.index.toString(), subindex: address.subindex.toString() },
      receiveName: ReceiveName.toString(receiveName),
      parameters,
      schema: Buffer.from(schema).toString("base64"),
      energy: ENERGY.toString(),
    };
  }

  /** Waits for a wallet-sent Stop or Resume and checks it did what it says. */
  async settle(kind: "stop" | "resume", txHash: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/i.test(txHash)) throw new Error("not a transaction hash");
    await this.grpc.waitForTransactionFinalization(TransactionHash.fromHexString(txHash), 90_000);
    const want = kind === "stop" ? "revoked" : "active";
    const now = await this.status();
    if (now !== want) throw new Error(`transaction finalized but the credential is ${now}, not ${want}`);
    return txHash;
  }

  async stop(reason = "owner pressed Stop"): Promise<string> {
    return this.sendWithKey("stop", reason);
  }

  async resume(reason = "owner resumed"): Promise<string> {
    return this.sendWithKey("resume", reason);
  }

  private async sendWithKey(kind: "stop" | "resume", reason: string): Promise<string> {
    if (!this.signer) throw new Error("no owner key here: sign Stop and Resume in the wallet");
    const plan = await this.plan(kind, reason);
    const { entry, parameters, address, receiveName } = this.call(kind, reason);
    const message = serializeUpdateContractParameters(CONTRACT, entry, parameters, Buffer.from(plan.schema, "base64").buffer);
    const sender = AccountAddress.fromBase58(this.owner);
    const { nonce } = await this.grpc.getNextAccountNonce(sender);
    const signed = await Transaction.sign(
      Transaction.updateContract({ amount: CcdAmount.zero(), address, receiveName, message }, Energy.create(ENERGY))
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.futureMinutes(5) })
        .build(),
      this.signer,
    );
    const hash = await this.grpc.sendTransaction(Transaction.finalize(signed));
    await this.grpc.waitForTransactionFinalization(hash, 90_000);
    return TransactionHash.toHexString(hash);
  }
}
