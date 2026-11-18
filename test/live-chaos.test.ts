import { describe, expect, it } from "vitest";
import { adaMandate } from "../demo/scenario.js";
import { ConcordiumSpendReader } from "../src/concordium/chain.js";
import { GrpcExternalKeyReader } from "../src/concordium/cis8.js";
import type { LiveConfig } from "../src/concordium/config.js";
import { ConcordiumCredentialReader } from "../src/concordium/credential.js";
import { isTransient, withReadRetries } from "../src/concordium/retry.js";
import { checkMandateCredential } from "../src/core/credential.js";
import { checkExternalBinding } from "../src/core/external-agent.js";
import { parseMandate } from "../src/core/mandate.js";
import { checkSpendProof } from "../src/core/spendproof.js";

/**
 * Chaos for the LIVE adapters (the code that talks to a Concordium node), driven by a fake node that fails
 * the ways a real one does: dropped connections, deadlines, internal errors, answers that are not final.
 * Every decision must come out as a refusal with a reason, never as a pass, and nothing is ever sent twice.
 */
const cfg = { caip2: "ccd:4221332d34e1694168c2a0c0b3fd0f27", network: "testnet" } as unknown as LiveConfig;
const ACCOUNT = "4UYEuowPxPRBVzuHsECy4UwMxprgyTQd74B7HRuFsCYPohJEM3";
const TX = "ab".repeat(32);
type Node = Record<string, (...a: unknown[]) => unknown>;
const node = (n: Node) => n as never;
const err = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});

describe("live adapters under a failing node", () => {
  it("dropped connections: reads are retried and succeed; sends are never retried", async () => {
    let reads = 0;
    let sends = 0;
    const g = withReadRetries(
      {
        getNextAccountNonce: async () => (++reads < 3 ? Promise.reject(err("read ECONNRESET")) : { nonce: { value: 7n }, allFinal: true }),
        sendBlockItem: async () => (++sends, Promise.reject(err("write ECONNRESET"))),
      },
      { tries: 3, baseMs: 1 },
    );
    expect(await g.getNextAccountNonce()).toMatchObject({ nonce: { value: 7n } });
    expect(reads).toBe(3);
    await expect(g.sendBlockItem()).rejects.toThrow("ECONNRESET");
    expect(sends).toBe(1);
  });

  it("a deadline is a decision: not retried, and the read fails", async () => {
    let calls = 0;
    const g = withReadRetries({ getBlockItemStatus: async () => (++calls, Promise.reject(err("deadline", "DEADLINE_EXCEEDED"))) }, { tries: 5, baseMs: 1 });
    await expect(g.getBlockItemStatus()).rejects.toThrow("deadline");
    expect(calls).toBe(1);
    expect(isTransient(err("x", "UNAVAILABLE"))).toBe(true);
    expect(isTransient(err("x", "DEADLINE_EXCEEDED"))).toBe(false);
  });

  it("an account with transactions not yet final: no spend proof passes", async () => {
    const r = new ConcordiumSpendReader(cfg, node({ getNextAccountNonce: async () => ({ nonce: { value: 5n }, allFinal: false }) }));
    expect(await r.nextNonce(ACCOUNT)).toBeUndefined();
    expect((await checkSpendProof({ v: 1, account: ACCOUNT, txs: [] }, { account: ACCOUNT, from: { nonce: "5", height: "1" }, asset: "CCD" }, r)).issues).toEqual(["spend_proof_unverifiable"]);
  });

  it("a payment the node has only committed (not finalized) does not count as seen", async () => {
    const r = new ConcordiumSpendReader(cfg, node({ getBlockItemStatus: async () => ({ status: "committed", outcomes: [] }) }));
    expect(await r.accountTx(TX)).toBeUndefined();
  });

  it("a node that errors: spend proofs, the Stop switch and external-key bindings all fail closed", async () => {
    const broken = node({
      getNextAccountNonce: async () => Promise.reject(err("internal", "INTERNAL")),
      getBlockItemStatus: async () => Promise.reject(err("internal", "INTERNAL")),
      getInstanceInfo: async () => Promise.reject(err("internal", "INTERNAL")),
      invokeContract: async () => Promise.reject(err("internal", "INTERNAL")),
    });
    const spend = new ConcordiumSpendReader(cfg, broken);
    expect((await checkSpendProof({ v: 1, account: ACCOUNT, txs: [TX] }, { account: ACCOUNT, from: { nonce: "0", height: "1" }, asset: "CCD" }, spend)).issues).toEqual(["spend_proof_unverifiable"]);

    const m = parseMandate({ ...adaMandate("KIT-BADGE", ACCOUNT), credential: { registry: "13059,0", holderKey: "ab".repeat(32) } });
    expect(await checkMandateCredential(m, new ConcordiumCredentialReader(broken))).toEqual(["credential_unverifiable"]);

    const key = { namespace: "eip155:84532", keyType: "secp256k1-compressed" as const, publicKey: "02ea78cb23e5c5bb51015b00a9e0fc81813a4199ce5a43b4c8c1c681d97c64bb4d" };
    const ext = new GrpcExternalKeyReader(broken, "12801,0", cfg.caip2);
    expect((await checkExternalBinding({ registry: "12801,0", ...key }, ACCOUNT, ext)).issues).toEqual(["external_key_unverifiable"]);
  });

  it("a node that answers garbage: still a refusal, never a pass", async () => {
    const odd = node({
      getNextAccountNonce: async () => ({ nonce: { value: 2n }, allFinal: true }),
      getBlockItemStatus: async () => ({ status: "finalized", outcome: { summary: { type: "accountTransaction" }, blockHash: undefined } }),
    });
    const r = new ConcordiumSpendReader(cfg, odd);
    const res = await checkSpendProof({ v: 1, account: ACCOUNT, txs: [TX, "cd".repeat(32)] }, { account: ACCOUNT, from: { nonce: "0", height: "1" }, asset: "CCD" }, r);
    expect(res.issues).toEqual(["spend_proof_unverifiable"]);
    expect(res.spentToday).toBeUndefined();
  });
});
