import { describe, expect, it } from "vitest";
import { isTransient, withReadRetries } from "../src/concordium/retry.js";
import { GRPC_CHANNEL_OPTIONS } from "../src/concordium/config.js";

const unavailable = () => Object.assign(new Error("read ECONNRESET"), { code: "UNAVAILABLE" });

describe("gRPC read retries (testnet nodes drop connections)", () => {
  it("retries a read that fails transiently, then returns its result", async () => {
    let calls = 0;
    const client = { base: 5, async getNextAccountNonce(x: number) { calls++; if (calls < 3) throw unavailable(); return this.base + x; } };
    const c = withReadRetries(client, { tries: 3, baseMs: 0 });
    await expect(c.getNextAccountNonce(1)).resolves.toBe(6);
    expect(calls).toBe(3);
  });

  it("gives up after the last try, and never retries a non-transient error", async () => {
    let calls = 0;
    const down = withReadRetries({ async getAccountInfo() { calls++; throw unavailable(); } }, { tries: 3, baseMs: 0 });
    await expect(down.getAccountInfo()).rejects.toThrow("ECONNRESET");
    expect(calls).toBe(3);
    calls = 0;
    const bad = withReadRetries({ async getAccountInfo() { calls++; throw Object.assign(new Error("not found"), { code: "NOT_FOUND" }); } }, { tries: 3, baseMs: 0 });
    await expect(bad.getAccountInfo()).rejects.toThrow("not found");
    expect(calls).toBe(1);
  });

  it("never retries a send: a failed submission fails closed, so nothing is sent twice", async () => {
    let calls = 0;
    const c = withReadRetries({ async sendAccountTransaction() { calls++; throw unavailable(); }, async sendBlockItem() { calls++; throw unavailable(); } }, { tries: 3, baseMs: 0 });
    await expect(c.sendAccountTransaction()).rejects.toThrow();
    await expect(c.sendBlockItem()).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("passes non-promise results (e.g. streams) through untouched", () => {
    const stream = { [Symbol.asyncIterator]: async function* () {} };
    const c = withReadRetries({ getIdentityProviders: () => stream }, { tries: 3, baseMs: 0 });
    expect(c.getIdentityProviders()).toBe(stream);
  });

  it("classifies transient errors", () => {
    expect(isTransient(unavailable())).toBe(true);
    expect(isTransient(new Error("connect ECONNREFUSED 1.2.3.4:20000"))).toBe(true);
    expect(isTransient(Object.assign(new Error("deadline"), { code: "DEADLINE_EXCEEDED" }))).toBe(false);
    expect(isTransient(new Error("account not found"))).toBe(false);
  });

  it("a connection the network dropped while idle is transient too (seen live: merchant reads failing right after a phone approval)", () => {
    expect(isTransient(Object.assign(new Error("Received RST_STREAM with code 2 triggered by internal client error: Protocol error"), { code: "INTERNAL" }))).toBe(true);
    expect(isTransient(Object.assign(new Error("Connection dropped"), { code: "UNAVAILABLE" }))).toBe(true);
    expect(isTransient(new Error("No connection established. Last error: read ECONNRESET"))).toBe(true);
    expect(isTransient(Object.assign(new Error("Received GOAWAY"), { code: "INTERNAL" }))).toBe(true);
    // Other INTERNAL errors are answers, not transport trouble.
    expect(isTransient(Object.assign(new Error("invalid token id"), { code: "INTERNAL" }))).toBe(false);
  });

  it("says which read failed, once it gives up (the merchant's refusal alone does not say why)", async () => {
    const logged: string[] = [];
    const down = withReadRetries({ async getTokenInfo() { throw unavailable(); } }, { tries: 2, baseMs: 0, log: (m) => logged.push(m) });
    await expect(down.getTokenInfo()).rejects.toThrow();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("getTokenInfo");
    expect(logged[0]).toContain("UNAVAILABLE");
  });

  it("the node client keeps its connection alive while idle (an approval on the phone takes a while)", () => {
    expect(GRPC_CHANNEL_OPTIONS["grpc.keepalive_time_ms"]).toBeGreaterThanOrEqual(30_000);
    expect(GRPC_CHANNEL_OPTIONS["grpc.keepalive_permit_without_calls"]).toBe(1);
  });
});
