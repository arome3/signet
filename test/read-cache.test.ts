import { afterEach, describe, expect, it, vi } from "vitest";
import { isRateLimit, isTransient, withReadCache } from "../src/concordium/retry.js";
import { registryTool } from "../src/concordium/registry.js";

const tx = (hex: string) => ({ buffer: Uint8Array.from(Buffer.from(hex, "hex")) });

describe("chain read cache (testnet node answered HTTP 429, 7 Dec)", () => {
  it("answers a finalized transaction's status from memory after the first read", async () => {
    let calls = 0;
    const c = withReadCache({ async getBlockItemStatus(_h: unknown) { calls++; return { status: "finalized", outcome: { n: calls } }; } });
    const a = await c.getBlockItemStatus(tx("aa".repeat(32)));
    await c.getBlockItemStatus(tx("aa".repeat(32)));
    await c.getBlockItemStatus(tx("aa".repeat(32)));
    expect(calls).toBe(1);
    expect(a).toEqual({ status: "finalized", outcome: { n: 1 } });
    await c.getBlockItemStatus(tx("bb".repeat(32)));
    expect(calls).toBe(2);
  });

  it("never keeps a status that can still change, or a failure", async () => {
    let calls = 0, fail = true;
    const c = withReadCache({
      async getBlockItemStatus(_h: unknown) { calls++; return { status: "committed" }; },
      async getBlockInfo(_h: unknown) { if (fail) { fail = false; throw new Error("UNAVAILABLE 429"); } return { blockHeight: 1n }; },
    });
    await c.getBlockItemStatus(tx("cc".repeat(32)));
    await c.getBlockItemStatus(tx("cc".repeat(32)));
    expect(calls).toBe(2);
    await expect(c.getBlockInfo(tx("dd".repeat(32)))).rejects.toThrow("429");
    await expect(c.getBlockInfo(tx("dd".repeat(32)))).resolves.toEqual({ blockHeight: 1n });
  });

  it("keeps contract instance info for 30 s only, and never caches state reads or sends", async () => {
    let t = 0, info = 0, invoke = 0, sends = 0;
    const c = withReadCache({
      async getInstanceInfo(_a: unknown) { return { n: ++info }; },
      async invokeContract(_x: unknown) { return { n: ++invoke }; },
      async sendAccountTransaction(_x: unknown) { return ++sends; },
    }, () => t);
    const addr = { index: 13059n, subindex: 0n };
    await c.getInstanceInfo(addr);
    t = 29_000;
    expect(await c.getInstanceInfo(addr)).toEqual({ n: 1 });
    t = 31_000;
    expect(await c.getInstanceInfo(addr)).toEqual({ n: 2 });
    await c.invokeContract(addr); await c.invokeContract(addr);
    await c.sendAccountTransaction(addr); await c.sendAccountTransaction(addr);
    expect([invoke, sends]).toEqual([2, 2]);
  });

  it("recognises the node's rate limit as transient and as a rate limit", () => {
    const e = Object.assign(new Error("Received HTTP status code 429"), { code: "UNAVAILABLE" });
    expect(isTransient(e)).toBe(true);
    expect(isRateLimit(e)).toBe(true);
    expect(isRateLimit(new Error("read ECONNRESET"))).toBe(false);
  });
});

describe("hosted Agent Registry calls", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ok = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { owner_account: "4GUE" } } }), { status: 200 });

  it("retries a rate-limited call, then returns the answer", async () => {
    const f = vi.fn().mockResolvedValueOnce(new Response("slow down", { status: 429 })).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", f);
    expect(await registryTool("https://mcp.example/mcp", "agent_by_token_address", {}, 1, 0)).toEqual({ data: { owner_account: "4GUE" } });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("reports a server it cannot reach as unreachable, never as 'not registered'", async () => {
    const f = vi.fn().mockImplementation(async () => new Response("slow down", { status: 429 }));
    vi.stubGlobal("fetch", f);
    const r = await registryTool("https://mcp.example/mcp", "agent_by_token_address", {}, 1, 0);
    expect(r.unreachable).toBe(true);
    expect(f).toHaveBeenCalledTimes(3);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    expect((await registryTool("https://mcp.example/mcp", "x", {}, 1, 0)).unreachable).toBe(true);
  });

  it("does not retry a real answer that says no", async () => {
    const f = vi.fn().mockResolvedValue(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ text: "agent not found" }] } }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    const r = await registryTool("https://mcp.example/mcp", "agent_by_token_address", {}, 1, 0);
    expect(r).toEqual({ error: "agent not found", unreachable: undefined });
    expect(f).toHaveBeenCalledTimes(1);
  });
});
