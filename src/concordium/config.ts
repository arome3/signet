import { readFileSync } from "node:fs";
import { AccountAddress, buildAccountSigner, parseWallet, type AccountSigner } from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { CONCORDIUM_TESTNET_CAIP2, CONCORDIUM_MAINNET_CAIP2 } from "@x402/concordium";
import { withFreshReads } from "./fresh.js";
import { withReadCache, withReadRetries } from "./retry.js";

export type NetworkName = "testnet" | "mainnet";

export interface LiveConfig {
  network: NetworkName;
  caip2: string;
  grpcHost: string;
  grpcPort: number;
  /** Concordium's hosted Agent Registry MCP server (Streamable HTTP). */
  registryMcpUrl: string;
  /**
   * The CIS-8004 Agent Registry instance this deployment trusts. Any contract can implement CIS-8004,
   * so badges from other instances are refused ("verifiers choose which registries they trust").
   */
  registryContract: { index: bigint; subindex: bigint };
  /** The CIS-8 External Key Registry trusted for external (EVM) agents, "index,subindex". */
  externalKeyRegistry: string;
  /** PLT used for payments (testnet: request one via the PLT issuance form, or use USDR if you hold it). */
  asset: string;
  /** Identity-provider indices treated as agent / business issuers. Empty = auto-detect by IdP name. */
  agentIdps: number[];
  businessIdps: number[];
}

export function loadConfig(env = process.env): LiveConfig {
  const network = (env.SIGNET_NETWORK ?? "testnet") as NetworkName;
  const list = (v?: string) => (v ? v.split(",").map((x) => Number(x.trim())).filter(Number.isFinite) : []);
  return {
    network,
    caip2: network === "mainnet" ? CONCORDIUM_MAINNET_CAIP2 : CONCORDIUM_TESTNET_CAIP2,
    grpcHost: env.CCD_GRPC_HOST ?? (network === "mainnet" ? "grpc.mainnet.concordium.software" : "grpc.testnet.concordium.com"),
    grpcPort: Number(env.CCD_GRPC_PORT ?? 20000),
    registryMcpUrl: env.AGENT_REGISTRY_MCP_URL ?? "https://agent-registry-mcp.concordium.com/mcp",
    registryContract: parseContract(env.AGENT_REGISTRY_CONTRACT ?? (network === "mainnet" ? "10082,0" : "12802,0")),
    // CIS-8 deployments per Concordium's hosted Agent Registry MCP (contract_info, 17 Nov 2026).
    externalKeyRegistry: contractRef(env.EXTERNAL_KEY_REGISTRY_CONTRACT ?? (network === "mainnet" ? "10081,0" : "12801,0")),
    asset: env.SIGNET_ASSET ?? "USDR",
    agentIdps: list(env.AGENT_IDP_INDICES),
    businessIdps: list(env.BUSINESS_IDP_INDICES),
  };
}

function parseContract(v: string): { index: bigint; subindex: bigint } {
  const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(v);
  if (!m) throw new Error(`AGENT_REGISTRY_CONTRACT must look like "12802,0", got "${v}"`);
  return { index: BigInt(m[1]), subindex: BigInt(m[2]) };
}

/** Normalised "index,subindex" (validated). */
function contractRef(v: string): string {
  const c = parseContract(v);
  return `${c.index},${c.subindex}`;
}

/**
 * Keep the node connection alive while idle: a merchant waits minutes for an owner's approval on the phone,
 * and the first reads after that ran into a connection the network had dropped (refusals: spend proof
 * unverifiable, token decimals lookup failed). A ping a minute is gentle; grpc-js backs off if a server objects.
 */
export const GRPC_CHANNEL_OPTIONS = {
  "grpc.keepalive_time_ms": 60_000,
  "grpc.keepalive_timeout_ms": 20_000,
  "grpc.keepalive_permit_without_calls": 1,
} as const;

export function grpcClient(cfg: LiveConfig): ConcordiumGRPCNodeClient {
  // Reads are retried on transient transport errors; sends never are (see retry.ts).
  // Immutable reads (finalized transactions, blocks) are answered from memory; see withReadCache.
  // State reads are pinned to the newest finalized block seen, so a lagging node cannot answer from the past (fresh.ts).
  return withFreshReads(withReadCache(withReadRetries(new ConcordiumGRPCNodeClient(cfg.grpcHost, cfg.grpcPort, credentials.createSsl(), { timeout: 15000, clientOptions: { ...GRPC_CHANNEL_OPTIONS } }))));
}

export interface LoadedAccount {
  address: string;
  accountAddress: AccountAddress.Type;
  signer: AccountSigner;
  /** First sign key, hex. Needed by @x402/concordium's facilitator signer. */
  privateKeyHex: string;
}

/**
 * Loads an account from a Concordium Wallet export (Browser Wallet: Settings > Export private key,
 * a JSON file with `value.accountKeys` and `value.address`).
 */
export function loadWalletExport(path: string): LoadedAccount {
  const wallet = parseWallet(readFileSync(path, "utf8"));
  const keys = wallet.value.accountKeys.keys as Record<string, { keys: Record<string, { signKey: string }> }>;
  const first = keys["0"]?.keys["0"]?.signKey;
  if (!first) throw new Error(`no sign key in ${path}`);
  return {
    address: wallet.value.address,
    accountAddress: AccountAddress.fromBase58(wallet.value.address),
    signer: buildAccountSigner(wallet),
    privateKeyHex: first,
  };
}

/** A contract instance on the explorer; `contract` is "index,subindex". */
export function explorerInstance(cfg: LiveConfig, contract: string) {
  const [i, sub] = contract.split(",");
  return `https://ccdexplorer.io/${cfg.network}/instance/${i}/${sub}`;
}

export function explorerTx(cfg: LiveConfig, hash: string) {
  return `https://ccdexplorer.io/${cfg.network}/transaction/${hash}`;
}
