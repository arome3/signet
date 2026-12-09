/**
 * Retries for gRPC READS against a Concordium node. Public testnet nodes drop connections now and then
 * (seen live: ECONNRESET on GetNextAccountSequenceNumber), which used to abort a whole run.
 *
 * Only transient transport errors (UNAVAILABLE, connection reset/refused) are retried, with exponential
 * backoff. Every `send*` method is passed through untouched: a failed submission fails closed and is never
 * resent here, so a transaction cannot go out twice. Deadlines are not retried (a timeout is a decision).
 */
import { noteTrouble } from "../core/health.js";

export interface RetryOptions {
  tries?: number;
  baseMs?: number;
  /** Told once a read finally fails (default: stderr), so a fail-closed refusal can be traced to its cause. */
  log?: (message: string) => void;
}

export function isTransient(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | undefined;
  if (err?.code === "UNAVAILABLE" || err?.code === "RESOURCE_EXHAUSTED" || isRateLimit(e)) return true;
  if (typeof err?.message !== "string") return false;
  // A connection the network dropped while idle: grpc-js reports the reset stream or GOAWAY as INTERNAL.
  // Browsers (the public verifier, gRPC-web over fetch) report a dropped request as a fetch failure.
  return /\b(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|RST_STREAM|GOAWAY)\b|Connection dropped|No connection established|Failed to fetch|NetworkError|Load failed/.test(err.message);
}

export function isRateLimit(e: unknown): boolean {
  const m = (e as { message?: unknown } | undefined)?.message;
  return typeof m === "string" && /\b429\b|RESOURCE_EXHAUSTED|Too Many Requests/i.test(m);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function withReadRetries<T extends object>(client: T, opts: RetryOptions = {}): T {
  const tries = Math.max(1, opts.tries ?? 4);
  const baseMs = opts.baseMs ?? 500;
  const log = opts.log ?? ((m: string) => console.error(m));
  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (typeof prop !== "string" || prop.startsWith("send")) return v.bind(target);
      return (...args: unknown[]) => {
        const call = () => v.apply(target, args);
        const first = call();
        if (!(first instanceof Promise)) return first;
        return (async () => {
          let pending: Promise<unknown> = first;
          for (let attempt = 1; ; attempt++) {
            try {
              return await pending;
            } catch (e) {
              if (attempt >= tries || !isTransient(e)) {
                const err = e as { code?: unknown; message?: unknown };
                if (err?.code !== "NOT_FOUND" && isTransient(e)) noteTrouble("chain", `${prop}: ${isRateLimit(e) ? "rate limited (HTTP 429)" : String(err?.code ?? "unavailable")}`);
                if (err?.code !== "NOT_FOUND") log(`[signet] chain read ${prop} failed after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${String(err?.code ?? "")} ${String(err?.message ?? e).slice(0, 200)}`);
                throw e;
              }
              // A rate limit (HTTP 429) clears in seconds, not milliseconds: wait longer before asking again.
              // Jitter (0.5x to 1.5x): readers that failed together must not retry together.
              await sleep((isRateLimit(e) ? baseMs * 4 : baseMs) * 2 ** (attempt - 1) * (0.5 + Math.random()));
              pending = call();
            }
          }
        })();
      };
    },
  });
}

/**
 * Remembers chain reads that can never change, so repeated checks stop costing node requests. Every purchase
 * re-proves the agent's spending from its past payments, and the merchant checks the same proof: without
 * this, each order re-read every payment and anchor since the mandate began, and the public testnet node
 * answered with HTTP 429 (seen live 7 Dec 2026: refusals "spend proof unverifiable", "mandate not published").
 *
 * Cached for good: a FINALIZED transaction's status (finality is final) and a block's info by hash.
 * Cached for 30 s: a contract instance's info (its owner and module; state reads go through invokeInstance,
 * which is never cached, so Stop takes effect at once). Failures and non-final statuses are never cached.
 */
const FOREVER = new Set(["getBlockItemStatus", "getBlockInfo"]);
const SHORT: Record<string, number> = { getInstanceInfo: 30_000 };
const MAX_ENTRIES = 5000;

function keyOf(arg: unknown): string | undefined {
  if (arg && typeof arg === "object") {
    const a = arg as { buffer?: unknown; index?: unknown; subindex?: unknown };
    if (a.buffer instanceof Uint8Array) return Buffer.from(a.buffer).toString("hex");
    if (typeof a.index === "bigint" && typeof a.subindex === "bigint") return `${a.index},${a.subindex}`;
  }
  return undefined;
}

export function withReadCache<T extends object>(client: T, now: () => number = Date.now): T {
  const cache = new Map<string, { v: unknown; until: number }>();
  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (typeof prop !== "string" || !(FOREVER.has(prop) || prop in SHORT)) return v.bind(target);
      return async (...args: unknown[]) => {
        const k = args.length === 1 ? keyOf(args[0]) : undefined;
        if (k === undefined) return v.apply(target, args);
        const key = prop + ":" + k, hit = cache.get(key);
        if (hit && hit.until > now()) return hit.v;
        const out = await v.apply(target, args);
        const keep = prop === "getBlockItemStatus" ? (out as { status?: unknown })?.status === "finalized" : true;
        if (keep) {
          if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
          cache.set(key, { v: out, until: FOREVER.has(prop) ? Infinity : now() + SHORT[prop]! });
        }
        return out;
      };
    },
  });
}
