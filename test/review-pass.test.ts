import { afterEach, describe, expect, it } from "vitest";
import type { LedgerEntry } from "../src/core/ledger.js";
import { progressOf } from "../src/owner/progress.js";
import { refusalAlert, type OwnerOrder } from "../src/owner/snapshot.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { OwnerConsole } from "../src/owner/console.js";

const t0 = Date.parse("2026-12-07T12:00:00Z");
let seq = 0;
const e = (type: string, data: Record<string, unknown>, s = 1): LedgerEntry => ({ seq: seq++, ts: new Date(t0 + s * 1000).toISOString(), type, actor: "moss", orderId: "o1", data } as unknown as LedgerEntry);
const run = { task: "Buy eggs", taskId: "eggs7", since: new Date(t0).toISOString(), ended: new Date(t0 + 60_000).toISOString(), ok: false };
const opts = { decimals: 6, waitingForOwner: false };

describe("review pass: what the owner page says", () => {
  it("never says 'No money moved' once the payment was sent and the shop's answer was lost, and offers no Try again", () => {
    for (const reason of ["payment_outcome_unknown", "status_524"]) {
      const p = progressOf(run, [e("request", { total: "4300000", asset: "EUDemo" }), e("payment_signed", { amount: "4300000", asset: "EUDemo" }, 2), e("payment_rejected", { reasons: [reason] }, 3)], opts);
      expect(p.steps.at(-1)!.text).toMatch(/may have been paid/);
      expect(p.steps.map((s) => s.text).join(" ")).not.toMatch(/No money moved/);
      expect(p.fix).toBeUndefined();
    }
    // A shop's explicit refusal still says it plainly.
    const refused = progressOf(run, [e("payment_signed", { amount: "1", asset: "EUDemo" }), e("payment_rejected", { reasons: ["price_mismatch"] }, 2)], opts);
    expect(refused.steps.at(-1)!.text).toMatch(/refused the payment.*No money moved/);
  });

  it("a missed approval is not a decline, and the fix is 'Ask me again'", () => {
    const p = progressOf(run, [e("mandate_check", { decision: "consent", reasons: ["per_payment_limit_exceeded"] }), e("consent_result", { approved: false, method: "timeout" }, 600)], opts);
    expect(p.steps.at(-1)!.text).toBe("You did not answer in time, so Moss did not pay");
    expect(p.fix).toBe("missed");
  });

  it("the owner's own no (or a missed approval) never raises the 'steered agent' alarm", () => {
    const now = new Date(t0 + 120_000);
    const o = (status: OwnerOrder["status"], i: number) => ({ orderId: `o${i}`, at: new Date(t0 + i * 1000).toISOString(), last: "", status, merchant: {}, total: "1", asset: "EUDemo", reasons: [] }) as unknown as OwnerOrder;
    expect(refusalAlert([o("declined", 1), o("declined", 2), o("declined", 3), o("declined", 4)], [], now)).toBeUndefined();
  });
});

describe("review pass: the owner console", () => {
  let s: Scenario | undefined;
  afterEach(() => s?.close());

  it("a hung chain read does not freeze the page: state answers within seconds, fail closed", async () => {
    s = await buildMockScenario();
    const sc = s;
    const page = new OwnerConsole({ agentName: "Moss", network: "test", decimals: 6, mandate: sc.signedMandate, ledger: () => sc.kitLedger, credentialStatus: () => new Promise(() => {}) });
    const at = Date.now();
    const st = await page.state();
    expect(Date.now() - at).toBeLessThan(6000);
    expect(st.credentialState).toBe("unverifiable");
  }, 10_000);
});
