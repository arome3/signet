import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLedger } from "../src/core/ledger.js";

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
