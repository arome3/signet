import { describe, expect, it } from "vitest";
import { BlockHash } from "@concordium/web-sdk";
import { StaleChainError, withFreshReads } from "../src/concordium/fresh.js";

const hash = (n: number) => BlockHash.fromHexString(n.toString(16).padStart(64, "0"));
const hex = (h: unknown) => (h === undefined ? undefined : BlockHash.toHexString(h as BlockHash.Type));

/** A fake node: its "last finalized block" can be set, and it records which block each read was asked at. */
function node(start: number) {
  const n = {
    height: start,
    asked: [] as (string | undefined)[],
    missing: new Set<string>(),
    statusDown: false,
    async getConsensusStatus() {
      if (n.statusDown) throw Object.assign(new Error("unavailable"), { code: "UNAVAILABLE" });
      return { lastFinalizedBlockHeight: BigInt(n.height), lastFinalizedBlock: hash(n.height) };
    },
    async getAccountInfo(_acct: string, block?: BlockHash.Type) {
      n.asked.push(hex(block));
      if (block && n.missing.has(hex(block)!)) throw Object.assign(new Error("account or block not found."), { code: "NOT_FOUND" });
      return { at: hex(block) };
    },
    async invokeContract(_ctx: unknown, block?: BlockHash.Type) {
      n.asked.push(hex(block));
      return { tag: "success", at: hex(block) };
    },
    async getBlockItemStatus(_tx: unknown) {
      return { status: "finalized", outcome: { blockHash: hash(900) } };
    },
    async getBlockInfo(h: BlockHash.Type) {
      return { blockHeight: BigInt(parseInt(hex(h)!, 16)) };
    },
    async getNextAccountNonce() {
      return { nonce: 7n };
    },
  };
  return n;
}

describe("fresh chain reads (a lagging node cannot answer from the past)", () => {
  it("pins a state read to the node's last finalized block", async () => {
    const n = node(100);
    const c = withFreshReads(n, { refreshMs: 0 });
    await c.getAccountInfo("a");
    await c.invokeContract({});
    expect(n.asked).toEqual([hex(hash(100)), hex(hash(100))]);
  });

  it("never goes backwards: a node behind the newest block seen is not believed", async () => {
    const n = node(100);
    const logs: string[] = [];
    const c = withFreshReads(n, { refreshMs: 0, log: (m) => logs.push(m) });
    await c.getAccountInfo("a");
    n.height = 95; // the next answer comes from a node 5 blocks behind
    await c.getAccountInfo("a");
    expect(n.asked[1]).toBe(hex(hash(100)));
    expect(logs.join(" ")).toMatch(/behind/);
  });

  it("a finalized transaction raises the floor: no later read answers from before it", async () => {
    const n = node(100);
    const c = withFreshReads(n, { refreshMs: 0 });
    await c.getBlockItemStatus("tx");
    await c.getAccountInfo("a");
    expect(n.asked[0]).toBe(hex(hash(900)));
  });

  it("a node without the pinned block is asked once more, then the read fails (callers fail closed)", async () => {
    const n = node(100);
    n.missing.add(hex(hash(100))!);
    const c = withFreshReads(n, { refreshMs: 0, retryMs: 0 });
    await expect(c.getAccountInfo("a")).rejects.toThrow("not found");
    expect(n.asked.length).toBe(2);
  });

  it("refuses when it cannot tell how new the chain is, and has no recent block to stand on", async () => {
    const n = node(100);
    n.statusDown = true;
    const c = withFreshReads(n, { refreshMs: 0 });
    await expect(c.getAccountInfo("a")).rejects.toBeInstanceOf(StaleChainError);
    expect(n.asked).toEqual([]);
  });

  it("keeps using a recently seen block for a short while if the status read fails, then refuses", async () => {
    let t = 0;
    const n = node(100);
    const c = withFreshReads(n, { refreshMs: 0, maxHeadAgeMs: 30_000, now: () => t });
    await c.getAccountInfo("a");
    n.statusDown = true;
    t = 10_000;
    await expect(c.getAccountInfo("a")).resolves.toEqual({ at: hex(hash(100)) });
    t = 40_000;
    await expect(c.getAccountInfo("a")).rejects.toBeInstanceOf(StaleChainError);
  });

  it("passes through a read that names its own block, and calls that take no block", async () => {
    const n = node(100);
    const c = withFreshReads(n, { refreshMs: 0 });
    await c.getAccountInfo("a", hash(42));
    expect(n.asked).toEqual([hex(hash(42))]);
    await expect(c.getNextAccountNonce()).resolves.toEqual({ nonce: 7n });
  });

  it("asks the node for its status at most once per refresh window", async () => {
    const n = node(100);
    let asks = 0;
    const orig = n.getConsensusStatus;
    n.getConsensusStatus = async () => (asks++, orig());
    let t = 0;
    const c = withFreshReads(n, { refreshMs: 1000, now: () => t });
    await Promise.all([c.getAccountInfo("a"), c.getAccountInfo("b"), c.invokeContract({})]);
    await c.getAccountInfo("c");
    expect(asks).toBe(1);
    t = 1500;
    await c.getAccountInfo("d");
    expect(asks).toBe(2);
  });
});
