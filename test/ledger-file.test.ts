import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashOf } from "../src/core/canonical.js";
import { AuditLedger, privateCommitment } from "../src/core/ledger.js";

describe("file-backed audit ledger (the live path)", () => {
  let dir: string | undefined;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it("persists entries whose data holds bigints, and a reload verifies with the same hashes", () => {
    dir = mkdtempSync(join(tmpdir(), "signet-ledger-"));
    const file = join(dir, "ledger.jsonl");
    const a = new AuditLedger(file);
    a.append({ type: "mandate_check", actor: "badge", orderId: "o1", data: { spentToday: 1_500_000n, projected: 2_000_000n, nested: { amounts: [1n, 2n] } } });
    a.append({ type: "payment_settled", actor: "badge", orderId: "o1", data: { amount: "500000", asset: "CCD" } });

    const b = new AuditLedger(file);
    expect(b.all.map((e) => e.hash)).toEqual(a.all.map((e) => e.hash));
    expect(b.verify()).toEqual({ ok: true, brokenAt: -1 });
    expect(b.all[0].data).toEqual({ spentToday: "1500000", projected: "2000000", nested: { amounts: ["1", "2"] } });
    // What is kept in memory is exactly what was written, so nothing changes across a restart.
    expect(a.all[0].data).toEqual(b.all[0].data);
  });
});

describe("private records: salted commitments and erasure (GDPR, EU AI Act Art. 12)", () => {
  let dir: string | undefined;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
  const order = { id: "o1", lines: [{ sku: "wine", qty: 1 }], buyer: "Ada" };

  it("commits to a private record with a random nonce, so the same record never gives the same public hash", () => {
    const l = new AuditLedger();
    const a = l.append({ type: "request", actor: "m", orderId: "o1", privateRecord: order });
    const b = l.append({ type: "request", actor: "m", orderId: "o2", privateRecord: order });
    expect(a.dataHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.dataHash).not.toBe(b.dataHash);
    expect(a.dataHash).not.toBe(hashOf(order)); // not guessable from the record alone
    const p = l.privateRecord(a.seq)!;
    expect(p.record).toEqual(order);
    expect(privateCommitment(p.nonce, p.record)).toBe(a.dataHash);
    expect(l.provePrivate(a.seq, p.nonce, order)).toBe(true);
    expect(l.provePrivate(a.seq, p.nonce, { ...order, buyer: "Eve" })).toBe(false);
  });

  it("keeps private records in a separate file that survives a restart, and erasure deletes record and nonce", () => {
    dir = mkdtempSync(join(tmpdir(), "signet-ledger-"));
    const file = join(dir, "ledger.jsonl");
    const l = new AuditLedger(file);
    const e = l.append({ type: "request", actor: "m", orderId: "o1", privateRecord: order });
    expect(readFileSync(file, "utf8")).not.toContain("Ada"); // the public log never holds the record

    const reloaded = new AuditLedger(file);
    expect(reloaded.privateRecord(e.seq)?.record).toEqual(order);
    const nonce = reloaded.privateRecord(e.seq)!.nonce;

    expect(reloaded.forget(e.seq)).toBe(true);
    expect(reloaded.privateRecord(e.seq)).toBeUndefined();
    expect(new AuditLedger(file).privateRecord(e.seq)).toBeUndefined(); // erased on disk too
    expect(readFileSync(file.replace(/\.jsonl$/, ".private.jsonl"), "utf8")).not.toContain(nonce);
    // The public chain is untouched: hashes, links and anchors stay valid after erasure.
    expect(new AuditLedger(file).verify().ok).toBe(true);
    expect(new AuditLedger(file).all[e.seq].dataHash).toBe(e.dataHash);
  });
});
