/**
 * Live Base (Sepolia) adapters over plain JSON-RPC and an x402 facilitator: no SDK, no new dependency.
 *
 *   BaseRpc              JSON-RPC with a deadline; any error or JSON-RPC error throws (callers fail closed)
 *   BaseLogsSpendReader  an address's outgoing USDC from Transfer logs (eth_getLogs in bounded block windows,
 *                        block times read from the chain), for the merchant's budget check
 *   BaseChainReader      transfers in a transaction (eth_getTransactionReceipt), with the EIP-3009 nonce from
 *                        USDC's AuthorizationUsed event, so a receipt can be checked against the order
 *   FacilitatorRail      x402 exact on Base: Signet's own checks first (core/evm.ts), then the facilitator's
 *                        /verify and /settle (it submits transferWithAuthorization and pays the gas)
 */
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { randomHex } from "../core/canonical.js";
import {
  addressTopic,
  authorizationDigest,
  AUTHORIZATION_USED_TOPIC,
  BASE_SEPOLIA,
  checkEvmPayment,
  createEvmPayment,
  evmNetwork,
  evmRequirements,
  sameAddress,
  TRANSFER_TOPIC,
  USDC_BASE_SEPOLIA,
  type Eip712Domain,
  type EvmSpendReader,
  type EvmWalletReader,
  type TransferAuthorization,
} from "../core/evm.js";
import { AUTH_CAPTURE_ESCROW, decodePaymentState, ESCROW_TOPICS, paymentStateCalldata, type EscrowState } from "../core/escrow.js";
import type { PaymentRail } from "../core/types.js";

export const BASE_SEPOLIA_RPC = "https://sepolia.base.org";
export const BASE_SEPOLIA_DOMAIN: Eip712Domain = { name: USDC_BASE_SEPOLIA.name, version: USDC_BASE_SEPOLIA.version, chainId: 84532n, verifyingContract: USDC_BASE_SEPOLIA.address };

export class BaseRpc {
  private id = 0;
  constructor(
    readonly url = BASE_SEPOLIA_RPC,
    private readonly f: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}
  async call<T>(method: string, params: unknown[]): Promise<T> {
    const r = await this.f(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }), signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new Error(`rpc_http_${r.status}`);
    const j = (await r.json()) as { result?: T; error?: { message?: string } };
    if (j.error || j.result === undefined) throw new Error(`rpc_error:${j.error?.message ?? "no result"}`);
    return j.result;
  }
}

const toBig = (h: string) => BigInt(h);

export class BaseLogsSpendReader implements EvmSpendReader {
  private readonly blockTimes = new Map<string, number>();
  constructor(
    private readonly rpc: BaseRpc,
    /** Base produces a block about every 2 s; windows stay under common public-RPC range limits. */
    private readonly o: { blockMs?: number; window?: number } = {},
  ) {}

  private async timeOf(blockHex: string): Promise<number> {
    let t = this.blockTimes.get(blockHex);
    if (t === undefined) {
      const b = await this.rpc.call<{ timestamp: string }>("eth_getBlockByNumber", [blockHex, false]);
      t = Number(toBig(b.timestamp)) * 1000;
      this.blockTimes.set(blockHex, t);
    }
    return t;
  }

  async transfersFrom(address: string, token: string, sinceMs: number): Promise<{ amount: bigint; time: number }[] | undefined> {
    try {
      const head = toBig(await this.rpc.call<string>("eth_blockNumber", []));
      const headTime = await this.timeOf("0x" + head.toString(16));
      // Start a little before `since` (block times drift), then filter on the real block times.
      const back = BigInt(Math.ceil((headTime - sinceMs) / (this.o.blockMs ?? 2000))) + 300n;
      const window = BigInt(this.o.window ?? 2000);
      const out: { amount: bigint; time: number }[] = [];
      for (let from = head > back ? head - back : 0n; from <= head; from += window) {
        const to = from + window - 1n < head ? from + window - 1n : head;
        const logs = await this.rpc.call<{ data: string; blockNumber: string; topics: string[] }[]>("eth_getLogs", [
          { address: token, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16), topics: [TRANSFER_TOPIC, addressTopic(address)] },
        ]);
        for (const l of logs) {
          const time = await this.timeOf(l.blockNumber);
          if (time >= sinceMs) out.push({ amount: toBig(l.data), time });
        }
      }
      return out;
    } catch {
      return undefined;
    }
  }
}

export class BaseChainReader {
  constructor(
    private readonly rpc: BaseRpc,
    private readonly token: string = USDC_BASE_SEPOLIA.address,
    readonly network: string = BASE_SEPOLIA,
  ) {}
  async transfers(txHash: string): Promise<{ from: string; to: string; asset: string; amount: string; authNonce?: string }[] | undefined> {
    try {
      const rc = await this.rpc.call<{ status: string; logs: { address: string; topics: string[]; data: string }[] } | null>("eth_getTransactionReceipt", [txHash]);
      if (!rc || rc.status !== "0x1") return undefined;
      const mine = rc.logs.filter((l) => sameAddress(l.address, this.token));
      const used = mine.find((l) => l.topics[0] === AUTHORIZATION_USED_TOPIC);
      const addr = (t: string) => "0x" + t.slice(26);
      return mine
        .filter((l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3)
        .map((l) => ({ from: addr(l.topics[1]), to: addr(l.topics[2]), asset: this.token, amount: toBig(l.data).toString(), ...(used ? { authNonce: used.topics[2] } : {}) }));
    } catch {
      return undefined;
    }
  }

  /**
   * The hold an x402 auth-capture `authorize` funded (core/escrow.ts), from the escrow's PaymentAuthorized
   * event: the payment-info hash (topic 1), then PaymentInfo's twelve words, the amount and the collector.
   * The token is this reader's; a hold in another token reads as not found.
   */
  async lockFunding(txHash: string): Promise<{ lockId: string; owner: string; token: string; recipients: string[]; amount: string; order: string; operator: string } | undefined> {
    try {
      const rc = await this.rpc.call<{ status: string; logs: { address: string; topics: string[]; data: string }[] } | null>("eth_getTransactionReceipt", [txHash]);
      if (!rc || rc.status !== "0x1") return undefined;
      const ev = rc.logs.find((l) => sameAddress(l.address, AUTH_CAPTURE_ESCROW) && l.topics[0] === ESCROW_TOPICS.PaymentAuthorized && l.topics.length === 2);
      if (!ev) return undefined;
      const w = (i: number) => ev.data.slice(2 + i * 64, 2 + (i + 1) * 64);
      if (ev.data.length !== 2 + 14 * 64) return undefined;
      const addr = (i: number) => "0x" + w(i).slice(24);
      if (!sameAddress(addr(3), this.token)) return undefined;
      return { lockId: ev.topics[1], operator: addr(0), owner: addr(1), recipients: [addr(2)], token: addr(3), order: "0x" + w(11), amount: BigInt("0x" + w(12)).toString() };
    } catch {
      return undefined;
    }
  }

  /** AuthCaptureEscrow.paymentState(hash): what is still held and what was captured. */
  async escrowState(hash: string): Promise<EscrowState | undefined> {
    try {
      return decodePaymentState(await this.rpc.call<string>("eth_call", [{ to: AUTH_CAPTURE_ESCROW, data: paymentStateCalldata(hash) }, "latest"]));
    } catch {
      return undefined;
    }
  }
}

/** x402 exact on Base through a facilitator (default https://x402.org/facilitator). */
export class FacilitatorRail implements PaymentRail {
  readonly network: string;
  constructor(
    private readonly o: {
      facilitatorUrl: string;
      domain?: Eip712Domain;
      network?: string;
      signer?: { privateKeyHex: string; address: string };
      fetch?: typeof fetch;
      /** Smart-wallet payers (e.g. Safe, as XDC AI uses): with a node, ERC-1271 signatures are checked on chain. */
      rpc?: BaseRpc;
    },
  ) {
    this.network = o.network ?? BASE_SEPOLIA;
    if (o.network && o.network !== BASE_SEPOLIA && !o.domain) throw new Error("a non-Base network needs its token domain (readTokenDomain)");
  }
  private get d() {
    return this.o.domain ?? BASE_SEPOLIA_DOMAIN;
  }
  async requirements(i: { payTo: string; asset: string; amount: bigint; memo?: string; maxTimeoutSeconds?: number }): Promise<PaymentRequirements> {
    return evmRequirements(this.d, this.network, i);
  }
  async createPayment(req: PaymentRequirements): Promise<PaymentPayload> {
    if (!this.o.signer) throw new Error("rail has no signer");
    return createEvmPayment(this.d, req, this.o.signer, () => randomHex(32));
  }
  private async post<T>(path: string, p: PaymentPayload, req: PaymentRequirements): Promise<T> {
    const r = await (this.o.fetch ?? fetch)(new URL(path, this.o.facilitatorUrl.replace(/\/?$/, "/")), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: 2, paymentPayload: p, paymentRequirements: req }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) throw new Error(`facilitator_${path}_${r.status}`);
    return (await r.json()) as T;
  }
  async verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    let c = checkEvmPayment(this.d, p, req);
    if (!c.ok && c.reason === "bad_authorization_signature" && this.o.rpc) {
      const a = p.payload?.authorization as TransferAuthorization;
      if (await isValidContractSignature(this.o.rpc, a.from, authorizationDigest(a, this.d), String(p.payload?.signature))) c = checkEvmPayment(this.d, p, req, { contractSignatureVerified: true });
    }
    if (!c.ok) return { isValid: false, invalidReason: c.reason, payer: c.payer };
    try {
      const v = await this.post<VerifyResponse>("verify", p, req);
      return v.isValid ? { ...v, payer: c.payer } : v;
    } catch (e) {
      return { isValid: false, invalidReason: String((e as Error).message), payer: c.payer };
    }
  }
  async settle(p: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const v = await this.verify(p, req);
    if (!v.isValid) return { success: false, errorReason: v.invalidReason, transaction: "", network: this.network as SettleResponse["network"], payer: v.payer };
    try {
      return await this.post<SettleResponse>("settle", p, req);
    } catch (e) {
      // Unknown outcome: the buyer keeps its hold; the order is never paid twice (EIP-3009 nonce = order).
      return { success: false, errorReason: String((e as Error).message), transaction: "", network: this.network as SettleResponse["network"], payer: v.payer };
    }
  }
  explorerTx(h: string) {
    return evmNetwork(this.network).explorerTx(h);
  }
}

/** ABI-decodes a single `string` return value. */
function abiString(hexData: string): string {
  const b = Buffer.from(hexData.replace(/^0x/, ""), "hex");
  if (b.length < 64) throw new Error("abi_string_short");
  const off = Number(BigInt("0x" + b.subarray(0, 32).toString("hex")));
  const len = Number(BigInt("0x" + b.subarray(off, off + 32).toString("hex")));
  if (off + 32 + len > b.length || len > 256) throw new Error("abi_string_bounds");
  return b.subarray(off + 32, off + 32 + len).toString("utf8");
}

/**
 * The token's EIP-712 domain as the contract itself reports it (name(), version(), on this chain). Signing
 * with a domain the token does not use makes every payment fail on chain, and signing with one an attacker
 * chose could make it valid elsewhere: so the live domain is read, compared with what the network's docs
 * publish (EVM_NETWORKS), and any difference or failure throws (callers fail closed).
 */
export async function readTokenDomain(rpc: BaseRpc, network: string, token?: string): Promise<Eip712Domain> {
  const n = evmNetwork(network);
  const address = token ?? n.usdc?.address;
  if (!address) throw new Error(`no USDC published for ${n.name}; pass the token address`);
  const [chainHex, nameHex, versionHex] = await Promise.all([
    rpc.call<string>("eth_chainId", []),
    rpc.call<string>("eth_call", [{ to: address, data: "0x06fdde03" }, "latest"]),
    rpc.call<string>("eth_call", [{ to: address, data: "0x54fd4d50" }, "latest"]),
  ]);
  if (BigInt(chainHex) !== n.chainId) throw new Error(`rpc is on chain ${BigInt(chainHex)}, not ${n.name}`);
  const name = abiString(nameHex);
  const version = abiString(versionHex);
  const listed = token === undefined || sameAddress(token, n.usdc?.address ?? "") ? n.usdc : undefined;
  if (listed && (listed.name !== name || (listed.version !== undefined && listed.version !== version))) throw new Error(`token domain ${name}/${version} differs from the published ${listed.name}/${listed.version ?? "?"}`);
  return { name, version, chainId: n.chainId, verifyingContract: address };
}

/**
 * ERC-1271: does the contract at `account` accept `signature` over `digest`? A smart wallet (a Safe) has no
 * private key, so its EIP-3009 authorization is checked by asking the wallet itself, as USDC does on chain.
 * Any failure (no code, revert, other return) is "no".
 */
export async function isValidContractSignature(rpc: BaseRpc, account: string, digest: Uint8Array, signature: string): Promise<boolean> {
  try {
    if (!/^0x[0-9a-fA-F]{40}$/.test(account) || !/^0x([0-9a-fA-F]{2})+$/.test(signature) || signature.length > 2 + 2 * 4096) return false;
    const code = await rpc.call<string>("eth_getCode", [account, "latest"]);
    if (!code || code === "0x") return false;
    const sig = Buffer.from(signature.slice(2), "hex");
    const padded = Buffer.concat([sig, Buffer.alloc((32 - (sig.length % 32)) % 32)]);
    const word = (n: number) => n.toString(16).padStart(64, "0");
    const data = "0x1626ba7e" + Buffer.from(digest).toString("hex") + word(64) + word(sig.length) + padded.toString("hex");
    const r = await rpc.call<string>("eth_call", [{ to: account, data }, "latest"]);
    return typeof r === "string" && r.toLowerCase().startsWith("0x1626ba7e");
  } catch {
    return false;
  }
}

/** Safe owners from chain (getOwners(), selector 0xa0e67e2b); undefined on any failure (callers fail closed). */
export class SafeOwnersReader implements EvmWalletReader {
  constructor(private readonly rpc: BaseRpc) {}
  async owners(wallet: string): Promise<string[] | undefined> {
    try {
      const r = Buffer.from((await this.rpc.call<string>("eth_call", [{ to: wallet, data: "0xa0e67e2b" }, "latest"])).replace(/^0x/, ""), "hex");
      const off = Number(BigInt("0x" + r.subarray(0, 32).toString("hex")));
      const n = Number(BigInt("0x" + r.subarray(off, off + 32).toString("hex")));
      if (n < 1 || n > 50 || off + 32 + n * 32 > r.length) return undefined;
      return Array.from({ length: n }, (_, i) => "0x" + r.subarray(off + 32 + i * 32 + 12, off + 64 + i * 32).toString("hex"));
    } catch {
      return undefined;
    }
  }
}
