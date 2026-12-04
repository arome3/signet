import { AccountAddress, BlockHash, CIS4, CIS4Contract, ContractAddress, ModuleReference, Timestamp, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import type { CredentialEntryView, CredentialRegistryReader, CredentialState } from "../core/credential.js";

/** "index,subindex" -> ContractAddress. */
export function contractAddress(address: string): ContractAddress.Type {
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(address);
  if (!m) throw new Error(`contract address must look like "12345,0", got "${address}"`);
  return ContractAddress.create(BigInt(m[1]), BigInt(m[2]));
}

/**
 * CIS-4 registries read from Concordium: instance owner and module from getInstanceInfo, status and entry
 * through the registry's own views (dry-run invocations). Errors propagate; callers fail closed.
 */
export class ConcordiumCredentialReader implements CredentialRegistryReader {
  private readonly contracts = new Map<string, Promise<CIS4Contract>>();
  constructor(private readonly grpc: ConcordiumGRPCClient) {}

  private contract(address: string): Promise<CIS4Contract> {
    let c = this.contracts.get(address);
    if (!c) {
      c = CIS4Contract.create(this.grpc, contractAddress(address));
      c.catch(() => this.contracts.delete(address));
      this.contracts.set(address, c);
    }
    return c;
  }

  async registry(address: string) {
    const info = await this.grpc.getInstanceInfo(contractAddress(address));
    return { owner: AccountAddress.toBase58(info.owner), module: ModuleReference.toHexString(info.sourceModule) };
  }

  async issuerKey(address: string): Promise<string | undefined> {
    return (await this.contract(address)).issuer();
  }

  async status(address: string, holderKey: string): Promise<CredentialState | undefined> {
    return toState(await (await this.contract(address)).credentialStatus(holderKey));
  }

  /** The registry's own credentialStatus view, invoked at a past block. */
  async statusAt(address: string, holderKey: string, blockHash: string): Promise<CredentialState | undefined> {
    return toState(await (await this.contract(address)).credentialStatus(holderKey, BlockHash.fromHexString(blockHash)));
  }

  async entry(address: string, holderKey: string): Promise<CredentialEntryView | undefined> {
    const e = await (await this.contract(address)).credentialEntry(holderKey);
    const i = e.credentialInfo;
    return {
      holderKey: i.holderPubKey,
      holderRevocable: i.holderRevocable,
      validFrom: Timestamp.toDate(i.validFrom).getTime(),
      validUntil: i.validUntil === undefined ? undefined : Timestamp.toDate(i.validUntil).getTime(),
      metadataUrl: i.metadataUrl.url,
      metadataHash: i.metadataUrl.hash,
    };
  }
}

function toState(s: CIS4.CredentialStatus): CredentialState | undefined {
  switch (s) {
    case CIS4.CredentialStatus.Active:
      return "active";
    case CIS4.CredentialStatus.Revoked:
      return "revoked";
    case CIS4.CredentialStatus.Expired:
      return "expired";
    case CIS4.CredentialStatus.NotActivated:
      return "not_activated";
    default:
      return undefined;
  }
}
