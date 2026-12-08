/**
 * Chain reads that can never answer from the past.
 *
 * A node behind a load balancer can lag: its "last finalized block" may be older than one another node (or
 * this process) has already seen. A state read sent without a block hash is answered at that node's last
 * finalized block, so a lagging node could say "Stop not pressed" or "badge active" for a few seconds after
 * the chain says otherwise. The read did not fail; it just answered from the past.
 *
 * This wrapper keeps the newest finalized block Signet has seen (from the node's consensus status, and from
 * every finalized transaction it looks up) and pins every state read that names no block to it. A node that
 * reports an older block than that is not believed. A node that does not have the pinned block yet answers
 * NOT_FOUND; the read is asked once more and otherwise fails, and callers fail closed. A read that names its
 * own block (an audit of a past state) is passed through untouched, as is everything else.
 */
import { BlockHash, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { noteTrouble } from "../core/health.js";

/** Methods whose second argument is the block to read at; unset means "the node's last finalized block". */
const PINNED = new Set(["invokeContract", "getAccountInfo", "getTokenInfo"]);
/** A block or two behind is routine between nodes (testnet finalizes every few seconds); more is worth a log line. */
const LAG_WORTH_LOGGING = 2n;

export interface FreshReadOptions {
  /** How long one consensus-status answer is reused before asking the node again (default 1 s). */
  refreshMs?: number;
  /** If the node's status cannot be read, the newest known block may still be used for this long (default 30 s). */
  maxHeadAgeMs?: number;
  /** Wait before asking again when a node does not have the pinned block yet (default 1 s). */
  retryMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Head {
  height: bigint;
  hash: BlockHash.Type;
  /** When a node last confirmed a block at least this new. */
  seenAt: number;
}

export class StaleChainError extends Error {
  readonly code = "STALE_CHAIN";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function withFreshReads<T extends object>(client: T, opts: FreshReadOptions = {}): T {
  const refreshMs = opts.refreshMs ?? 1000;
  const maxHeadAgeMs = opts.maxHeadAgeMs ?? 30_000;
  const retryMs = opts.retryMs ?? 1000;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.error(m));
  const g = client as unknown as ConcordiumGRPCClient;
  let head: Head | undefined;
  let askedAt = -Infinity;
  let inflight: Promise<Head> | undefined;

  /** Raise the newest known block; never lower it. */
  const offer = (height: bigint, hash: BlockHash.Type) => {
    if (!head || height > head.height) head = { height, hash, seenAt: now() };
    else if (height === head.height) head.seenAt = now();
    else if (head.height - height > LAG_WORTH_LOGGING) {
      log(`[signet] chain node is behind: its last finalized block is ${height}, Signet has seen ${head.height}. Reads stay pinned to ${head.height}.`);
    }
  };

  const current = async (): Promise<Head> => {
    if (head && now() - askedAt < refreshMs) return head;
    inflight ??= (async () => {
      try {
        const cs = await g.getConsensusStatus();
        offer(cs.lastFinalizedBlockHeight, cs.lastFinalizedBlock);
        askedAt = now();
      } catch (e) {
        // The newest block we already know is still a safe floor, for a short while.
        if (!head || now() - head.seenAt > maxHeadAgeMs) {
          noteTrouble("chain", "cannot read the newest finalized block");
          throw new StaleChainError(`cannot tell how new the chain is: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        }
      }
      return head!;
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  return new Proxy(client, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      if (prop === "getBlockItemStatus") {
        // A finalized transaction is a block we have seen: no later read may answer from before it.
        return async (...args: unknown[]) => {
          const st = await v.apply(target, args);
          const hash = (st as { status?: string; outcome?: { blockHash?: BlockHash.Type } })?.status === "finalized" ? (st as any).outcome?.blockHash : undefined;
          if (hash) {
            try {
              const info = await g.getBlockInfo(hash);
              offer(BigInt(info.blockHeight), hash);
            } catch {
              // Only a floor; the status itself is still right.
            }
          }
          return st;
        };
      }
      if (typeof prop !== "string" || !PINNED.has(prop)) return v.bind(target);
      return async (...args: unknown[]) => {
        if (args[1] !== undefined) return v.apply(target, args); // the caller chose the block
        const h = await current();
        try {
          return await v.call(target, args[0], h.hash, ...args.slice(2));
        } catch (e) {
          if ((e as { code?: unknown })?.code !== "NOT_FOUND") throw e;
          // Either the thing is missing, or this node has not reached the block yet: ask once more.
          await sleep(retryMs);
          return v.call(target, args[0], h.hash, ...args.slice(2));
        }
      };
    },
  });
}
