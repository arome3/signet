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
  AUTHORIZATION_USED_TOPIC,
  BASE_SEPOLIA,
  checkEvmPayment,
  createEvmPayment,
  evmRequirements,
  sameAddress,
  TRANSFER_TOPIC,
  USDC_BASE_SEPOLIA,
  type Eip712Domain,
  type EvmSpendReader,
} from "../core/evm.js";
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
  readonly network = BASE_SEPOLIA;
  constructor(
    private readonly rpc: BaseRpc,
    private readonly token = USDC_BASE_SEPOLIA.address,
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
}

/** x402 exact on Base through a facilitator (default https://x402.org/facilitator). */
export class FacilitatorRail implements PaymentRail {
  readonly network = BASE_SEPOLIA;
  constructor(
    private readonly o: { facilitatorUrl: string; domain?: Eip712Domain; signer?: { privateKeyHex: string; address: string }; fetch?: typeof fetch },
  ) {}
  private get d() {
    return this.o.domain ?? BASE_SEPOLIA_DOMAIN;
  }
  async requirements(i: { payTo: string; asset: string; amount: bigint; memo?: string; maxTimeoutSeconds?: number }): Promise<PaymentRequirements> {
    return evmRequirements(this.d, BASE_SEPOLIA, i);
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
    const c = checkEvmPayment(this.d, p, req);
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
    if (!v.isValid) return { success: false, errorReason: v.invalidReason, transaction: "", network: BASE_SEPOLIA, payer: v.payer };
    try {
      return await this.post<SettleResponse>("settle", p, req);
    } catch (e) {
      // Unknown outcome: the buyer keeps its hold; the order is never paid twice (EIP-3009 nonce = order).
      return { success: false, errorReason: String((e as Error).message), transaction: "", network: BASE_SEPOLIA, payer: v.payer };
    }
  }
  explorerTx(h: string) {
    return `https://sepolia.basescan.org/tx/${h}`;
  }
}
