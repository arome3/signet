import {
  AccountAddress,
  ContractAddress,
  ContractName,
  deserializeReceiveReturnValue,
  EntrypointName,
  InitName,
  Parameter,
  ReceiveName,
  ReturnValue,
  tokenAddressFromBase58,
  type ConcordiumGRPCClient,
} from "@concordium/web-sdk";
import { Buffer } from "buffer";
import { cardBytesIssues } from "../core/a2a.js";
import type { AgentRegistry, BadgeVerdict } from "../core/types.js";
import { noteTrouble } from "../core/health.js";

/**
 * Reads CIS-8004 badges straight from the registry contract over gRPC (or gRPC-web, in a browser): the
 * `agentOf` view decoded with the module's embedded schema, and the Agent Card hash compared with the
 * bytes at `agent_uri`. No hosted service in between, so the public verifier trusts only the chain.
 */
export class GrpcAgentRegistry implements AgentRegistry {
  private meta?: Promise<{ name: string; schema: ArrayBuffer }>;
  constructor(
    private readonly grpc: ConcordiumGRPCClient,
    private readonly registry: { index: bigint; subindex: bigint },
    private readonly network: string,
    private readonly opts: { checkCard?: boolean; fetch?: typeof fetch } = {},
  ) {}

  private contractMeta() {
    this.meta ??= (async () => {
      const info = await this.grpc.getInstanceInfo(ContractAddress.create(this.registry.index, this.registry.subindex));
      const schema = await this.grpc.getEmbeddedSchema(info.sourceModule);
      if (!schema) throw new Error("registry module has no embedded schema");
      return { name: InitName.toString(info.name).replace(/^init_/, ""), schema: schema.buffer };
    })().catch((e) => {
      this.meta = undefined; // a failed read must not stick: ask the node again next time
      throw e;
    });
    return this.meta;
  }

  async check(badge: string): Promise<BadgeVerdict> {
    const base: BadgeVerdict = { badge, network: this.network, found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: [] };
    let ta: ReturnType<typeof tokenAddressFromBase58>;
    try {
      ta = tokenAddressFromBase58(badge);
    } catch {
      return { ...base, issues: ["badge_malformed"] };
    }
    if (ta.contract.index !== this.registry.index || ta.contract.subindex !== this.registry.subindex) return { ...base, issues: ["untrusted_registry"] };
    const { name, schema } = await this.contractMeta();
    const id = Buffer.from(ta.id, "hex");
    if (id.length !== 8) return { ...base, issues: ["badge_malformed"] };
    const param = Buffer.concat([Buffer.from([8]), id]);
    const res = await this.grpc.invokeContract({ contract: ContractAddress.create(ta.contract.index, ta.contract.subindex), method: ReceiveName.fromString(`${name}.agentOf`), parameter: Parameter.fromBuffer(toArrayBuffer(param)) });
    if (res.tag !== "success" || !res.returnValue) return { ...base, issues: ["registry_read_failed"] };
    const v = deserializeReceiveReturnValue(toArrayBuffer(ReturnValue.toBuffer(res.returnValue)), schema, ContractName.fromString(name), EntrypointName.fromString("agentOf")) as { Some?: [Record<string, any>] };
    const d = v?.Some?.[0];
    if (!d) return { ...base, issues: ["not_registered"] };
    const some = (x: any) => (x && Array.isArray(x.Some) ? x.Some[0] : undefined);
    const verdict: BadgeVerdict = {
      ...base,
      found: true,
      active: !!d.status?.Active,
      owner: String(d.owner_account),
      agentWallet: some(d.agent_wallet),
      agentUri: some(d.agent_uri),
    };
    if (!verdict.active) verdict.issues.push("status_revoked");
    const meta = (d.on_chain_metadata as { key: string; value: unknown }[] | undefined)?.find((m) => m.key === "signet.mandate");
    if (meta) verdict.mandateHash = Buffer.from((meta.value as (string | number)[]).map(Number)).toString("utf8");
    const want = some(d.metadata_hash) as (string | number)[] | undefined;
    let cardIssues: string[] = [];
    if (this.opts.checkCard !== false && verdict.agentUri && want) {
      let unreachable = false;
      try {
        const res = await (this.opts.fetch ?? fetch)(verdict.agentUri, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const got = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
        verdict.cardHashMatches = got === Buffer.from(want.map(Number)).toString("hex");
        // The card the owner pinned must also agree with the chain about badge, owner and wallet.
        if (verdict.cardHashMatches) cardIssues = cardBytesIssues(bytes, { badge, owner: verdict.owner, agentWallet: verdict.agentWallet, caip2: this.network });
      } catch (e) {
        // The card host did not answer: not a tampered card (see registry.ts).
        verdict.cardHashMatches = false;
        unreachable = true;
        noteTrouble("registry", `agent card: ${String((e as Error).message ?? e).slice(0, 60)}`);
      }
      if (unreachable) verdict.issues.push("registry_unreachable");
      else if (!verdict.cardHashMatches) verdict.issues.push("card_hash_mismatch");
      verdict.issues.push(...cardIssues);
    }
    verdict.verified = verdict.found && verdict.active && verdict.cardHashMatches && cardIssues.length === 0;
    // Owner account must exist on chain.
    try {
      await this.grpc.getAccountInfo(AccountAddress.fromBase58(verdict.owner!));
    } catch {
      verdict.issues.push("owner_account_unknown");
      verdict.verified = false;
    }
    return verdict;
  }
}

function toArrayBuffer(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}
