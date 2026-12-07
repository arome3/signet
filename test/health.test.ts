import { afterEach, describe, expect, it, vi } from "vitest";
import { clearTrouble, noteTrouble, recentTrouble } from "../src/core/health.js";
import { withReadRetries } from "../src/concordium/retry.js";
import { registryTool } from "../src/concordium/registry.js";

describe("health line: recent failures outside Signet", () => {
  afterEach(() => (clearTrouble(), vi.unstubAllGlobals()));

  it("a chain read that failed after its retries is noted, with the rate limit named; a missing item is not", async () => {
    const c = withReadRetries({ async getAccountInfo() { throw Object.assign(new Error("Received HTTP status code 429"), { code: "UNAVAILABLE" }); }, async getBlockItemStatus() { throw Object.assign(new Error("not found"), { code: "NOT_FOUND" }); } }, { tries: 1, log: () => {} });
    await expect(c.getBlockItemStatus()).rejects.toThrow();
    expect(recentTrouble()).toEqual([]);
    await expect(c.getAccountInfo()).rejects.toThrow();
    expect(recentTrouble()).toMatchObject([{ service: "chain", detail: "getAccountInfo: rate limited (HTTP 429)", count: 1 }]);
  });

  it("the registry is noted only when it stayed unreachable, and old trouble fades after two minutes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("busy", { status: 503 })));
    await registryTool("https://mcp.example/mcp", "agent_by_token_address", {}, 1, 0);
    expect(recentTrouble().map((t) => t.service)).toEqual(["registry"]);
    noteTrouble("witness", "HTTP 502", Date.now() - 200_000);
    expect(recentTrouble().map((t) => t.service)).toEqual(["registry"]);
  });
});
