import { AccountAddress, ContractAddress, Energy, InitName, Parameter, ReceiveName, ReturnValue, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { type Cis8Registration, type ExternalKey, type ExternalKeyReader, ownerOfKeyParam, parseOwnerOfKey } from "../core/external-agent.js";

/**
 * CIS-8 External Key Registry over gRPC (read-only `invokeInstance`, nothing is sent).
 * Testnet <12801,0>, mainnet <10081,0> (Concordium's hosted Agent Registry MCP, `contract_info`, 17 Nov 2026);
 * module 3236c12f...afd, contract name "CIS-8".
 */
export const CIS8_DEFAULT = { testnet: "12801,0", mainnet: "10081,0" } as const;

/**
 * The standard's rejection codes (CIS-8 "Rejection errors"). The deployed contract uses them: a dry-run
 * with a bad proof was rejected with -7100 (17 Nov 2026). Its own extra errors (ParseParams, NotAdmin,
 * ...) have codes the standard does not fix.
 */
export const CIS8_ERRORS: Record<number, string> = {
  [-7100]: "InvalidProof",
  [-7101]: "UnsupportedProofScheme",
  [-7102]: "MalformedExternalKey",
  [-7103]: "Unauthorized",
  [-7104]: "AlreadyRegistered",
  [-7105]: "NotRegistered",
  [-7106]: "AmbiguousIdentifier",
  [-7107]: "UnsupportedKeyType",
  [-7108]: "InvalidMetadata",
};

export function cis8ErrorName(code: number | bigint): string | undefined {
  return CIS8_ERRORS[Number(code)];
}

export function parseContractRef(v: string): { index: bigint; subindex: bigint } {
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(v);
  if (!m) throw new Error(`contract must look like "12801,0", got "${v}"`);
  return { index: BigInt(m[1]), subindex: BigInt(m[2]) };
}

export class GrpcExternalKeyReader implements ExternalKeyReader {
  private name?: Promise<string>;
  readonly contract: { index: bigint; subindex: bigint };
  constructor(
    private readonly grpc: ConcordiumGRPCClient,
    readonly registry: string,
    readonly network: string,
  ) {
    this.contract = parseContractRef(registry);
  }

  /** The contract's name ("CIS-8"), read from the instance once. */
  contractName(): Promise<string> {
    this.name ??= this.grpc.getInstanceInfo(ContractAddress.create(this.contract.index, this.contract.subindex)).then((i) => InitName.toString(i.name).replace(/^init_/, ""));
    return this.name;
  }

  async ownerOfKey(key: ExternalKey): Promise<Cis8Registration | undefined> {
    const name = await this.contractName();
    const res = await this.grpc.invokeContract({
      contract: ContractAddress.create(this.contract.index, this.contract.subindex),
      method: ReceiveName.fromString(`${name}.ownerOfKey`),
      parameter: Parameter.fromBuffer(toArrayBuffer(ownerOfKeyParam(key))),
      energy: Energy.create(100_000n),
    });
    if (res.tag !== "success" || !res.returnValue) throw new Error("ownerOfKey failed");
    return parseOwnerOfKey(ReturnValue.toBuffer(res.returnValue), (b) => AccountAddress.fromBuffer(toArrayBuffer(b)).address);
  }
}

function toArrayBuffer(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}
