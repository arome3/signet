/**
 * Retries for gRPC READS against a Concordium node. Public testnet nodes drop connections now and then
 * (seen live: ECONNRESET on GetNextAccountSequenceNumber), which used to abort a whole run.
 *
 * Only transient transport errors (UNAVAILABLE, connection reset/refused) are retried, with exponential
 * backoff. Every `send*` method is passed through untouched: a failed submission fails closed and is never
 * resent here, so a transaction cannot go out twice. Deadlines are not retried (a timeout is a decision).
 */
export interface RetryOptions {
  tries?: number;
  baseMs?: number;
  /** Told once a read finally fails (default: stderr), so a fail-closed refusal can be traced to its cause. */
  log?: (message: string) => void;
}

export function isTransient(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | undefined;
  if (err?.code === "UNAVAILABLE") return true;
  if (typeof err?.message !== "string") return false;
  // A connection the network dropped while idle: grpc-js reports the reset stream or GOAWAY as INTERNAL.
  return /\b(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|RST_STREAM|GOAWAY)\b|Connection dropped|No connection established/.test(err.message);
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
                if (err?.code !== "NOT_FOUND") log(`[signet] chain read ${prop} failed after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${String(err?.code ?? "")} ${String(err?.message ?? e).slice(0, 200)}`);
                throw e;
              }
              await sleep(baseMs * 2 ** (attempt - 1));
              pending = call();
            }
          }
        })();
      };
    },
  });
}
