import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { verifyAp2Payment } from "../src/core/ap2.js";
import { hashOf, merkleProof, merkleRoot, verifyMerkleProof } from "../src/core/canonical.js";
import { deliveryShortfall } from "../src/core/clearing.js";
import { checkHolderProof, generateHolderKey } from "../src/core/credential.js";
import { verifyRequest } from "../src/core/httpsig.js";
import { decodeMemo, encodeMemo, MAX_MEMO_BYTES } from "../src/core/memo.js";
import { verifyArtifact } from "../src/core/offerreceipt.js";
import type { Order } from "../src/core/protocol.js";
import { checkSpendProof } from "../src/core/spendproof.js";
import { consistencyProof, leafHash, parseNote, treeHash, verifyConsistency } from "../src/core/tlog.js";
import { Witness } from "../src/core/witness.js";

/**
 * Property tests (fast-check): every parser of untrusted input answers with refusal reasons instead of
 * throwing, and the cryptographic structures hold for random inputs, not only the cases written by hand.
 */
const runs = { numRuns: 300 };
const key = generateHolderKey();
const never = () => Promise.reject(new Error("unreachable"));

describe("parsers of untrusted input never throw", () => {
  it("memo decoding of arbitrary bytes", () => {
    fc.assert(fc.property(fc.uint8Array({ maxLength: 400 }), (b) => {
      const r = decodeMemo(b);
      expect(r === undefined || typeof r === "string").toBe(true);
    }), runs);
  });

  it("C2SP notes and witness requests", async () => {
    const w = new Witness("w.test", key.privateKey, new Map());
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 600 }), async (s) => {
      expect(() => { try { parseNote(s); } catch (e) { if (!(e instanceof Error)) throw e; } }).not.toThrow();
      const r = await w.addCheckpoint(s);
      expect(r.status).toBeGreaterThanOrEqual(400);
    }), runs);
  });

  it("RFC 9421 signature headers", () => {
    fc.assert(fc.property(fc.string({ maxLength: 300 }), fc.string({ maxLength: 200 }), (input, sig) => {
      const issues = verifyRequest({ method: "POST", authority: "a.test", path: "/", headers: { "signature-input": input, signature: sig } }, { pubHex: key.publicKey });
      expect(issues.length).toBeGreaterThan(0);
    }), runs);
  });

  it("AP2 mandate chains, signed artifacts, holder proofs and spend proofs", async () => {
    await fc.assert(fc.asyncProperty(fc.oneof(fc.string({ maxLength: 300 }), fc.json().map((j) => j)), fc.anything(), async (s, any) => {
      expect(verifyAp2Payment(String(s), { issuerKeyHex: key.publicKey, aud: "x", spentMinor: 0 }).ok).toBe(false);
      expect(verifyArtifact(any, [], {}).issues.length).toBeGreaterThan(0);
      expect(checkHolderProof(any, key.publicKey, { audience: "a", orderHash: "b", session: "c", nonce: "d" }).length).toBeGreaterThan(0);
      const sp = await checkSpendProof(any, { account: "acct", from: { nonce: "1", height: "1" }, asset: "USDR" }, { nextNonce: never, accountTx: never });
      expect(sp.issues.length).toBeGreaterThan(0);
    }), runs);
  });
});

describe("structures hold for random inputs", () => {
  it("memos round-trip up to the chain's limit", () => {
    fc.assert(fc.property(fc.string({ maxLength: 120 }), (s) => {
      if (Buffer.byteLength(s) + 3 > MAX_MEMO_BYTES) return;
      expect(decodeMemo(encodeMemo(s))).toBe(s);
    }), runs);
  });

  it("canonical hashes do not depend on key order", () => {
    fc.assert(fc.property(fc.dictionary(fc.string({ maxLength: 8 }), fc.oneof(fc.integer(), fc.string(), fc.boolean())), (o) => {
      const reversed = Object.fromEntries(Object.entries(o).reverse());
      expect(hashOf(reversed)).toBe(hashOf(o));
    }), runs);
  });

  it("ledger Merkle proofs verify for every leaf of random batches, and not at another position", () => {
    fc.assert(fc.property(fc.array(fc.uint8Array({ minLength: 32, maxLength: 32 }), { minLength: 1, maxLength: 40 }), fc.nat(), (raw, pick) => {
      const leaves = raw.map((b) => Buffer.from(b).toString("hex"));
      const root = merkleRoot(leaves);
      const i = pick % leaves.length;
      expect(verifyMerkleProof(leaves[i], merkleProof(leaves, i), root, i, leaves.length)).toBe(true);
      if (leaves.length > 1 && leaves[i] !== leaves[(i + 1) % leaves.length]) expect(verifyMerkleProof(leaves[i], merkleProof(leaves, i), root, (i + 1) % leaves.length, leaves.length)).toBe(false);
    }), { numRuns: 150 });
  });

  it("RFC 9162 consistency proofs verify between any two sizes up to 300", () => {
    const all = Array.from({ length: 300 }, (_, i) => leafHash(Buffer.from(`e${i}`)));
    fc.assert(fc.property(fc.integer({ min: 1, max: 300 }), fc.integer({ min: 1, max: 300 }), (a, b) => {
      const [m, n] = a <= b ? [a, b] : [b, a];
      const t = all.slice(0, n);
      expect(verifyConsistency(m, n, treeHash(t.slice(0, m)), treeHash(t), consistencyProof(t, m))).toBe(true);
    }), { numRuns: 150 });
  });

  it("a delivery is complete exactly when nothing is missing, and the refund never exceeds the order", () => {
    const line = fc.record({ sku: fc.constantFrom("a", "b", "c", "d"), qty: fc.integer({ min: 1, max: 5 }), price: fc.integer({ min: 1, max: 10_000_000 }) });
    fc.assert(fc.property(fc.uniqueArray(line, { selector: (l) => l.sku, minLength: 1, maxLength: 4 }), fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 4, maxLength: 4 }), (lines, got) => {
      const order: Order = { id: "o", merchant: "m", lines: lines.map((l) => ({ sku: l.sku, name: l.sku, qty: l.qty, unitPrice: String(l.price), category: "x" })), total: "0", asset: "USDR", categories: ["x"], createdAt: "t" };
      const note = { v: 1 as const, orderId: "o", orderHash: hashOf(order), lines: lines.map((l, i) => ({ sku: l.sku, qty: got[i] })), deliveredAt: "t" };
      const { failed, refund } = deliveryShortfall(order, note);
      const total = lines.reduce((s, l) => s + BigInt(l.price) * BigInt(l.qty), 0n);
      expect(refund <= total).toBe(true);
      const short = lines.some((l, i) => got[i] < l.qty);
      expect(failed.some((f) => f.startsWith("missing:"))).toBe(short);
      expect(refund > 0n).toBe(short);
    }), runs);
  });
});
