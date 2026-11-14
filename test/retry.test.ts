import { describe, expect, it } from "vitest";
import { isTransient, withReadRetries } from "../src/concordium/retry.js";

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
});
