import { describe, expect, it } from "vitest";
import { ATTACKS, buildAttackScene } from "../demo/attacks.js";
import { buildMockScenario } from "../demo/scenario.js";
import { OwnerConsole } from "../src/owner/console.js";
import { ownerSnapshot, refusalAlert, type OwnerOrder } from "../src/owner/snapshot.js";

/** Human oversight (Art. 26(5)): a run of refusals raises an alert on the owner page that points to Stop. */
describe("refusal-rate alert on the owner page", () => {
  const now = new Date("2026-11-20T12:00:00Z");
  const at = (minAgo: number) => new Date(now.getTime() - minAgo * 60_000).toISOString();
  const order = (minAgo: number, status: OwnerOrder["status"], reasons: string[] = []): OwnerOrder => ({ orderId: `o${minAgo}${status}`, at: at(minAgo), last: at(minAgo), status, merchant: {}, categories: [], reasons });

  it("needs both enough refusals and a high enough share, inside the window", () => {
    const refused = (m: number, r = "price_mismatch:wine") => order(m, "refused", [r]);
    // 2 refusals of 2: too few to alert.
    expect(refusalAlert([refused(5), refused(6)], [], now)).toBeUndefined();
    // 3 of 8: enough refusals, too small a share.
    expect(refusalAlert([refused(5), refused(6), refused(7), ...[1, 2, 3, 4, 8].map((m) => order(m, "paid"))], [], now)).toBeUndefined();
    // 3 refusals, but one is outside the hour.
    expect(refusalAlert([refused(5), refused(6), refused(61), order(2, "paid")], [], now)).toBeUndefined();
    // 3 of 4 in the hour, plus a refusal before any order: alert, reasons by frequency.
    const a = refusalAlert([refused(5), refused(6, "merchant_not_listed"), refused(7), order(2, "paid")], [{ at: at(9), reasons: ["credential_revoked"] }], now);
    expect(a).toEqual({
      refused: 4,
      attempts: 5,
      windowMinutes: 60,
      reasons: [
        { reason: "price_mismatch:wine", count: 2 },
        { reason: "credential_revoked", count: 1 },
        { reason: "merchant_not_listed", count: 1 },
      ],
      since: at(9),
    });
    // The owner's own policy: stricter window and threshold.
    expect(refusalAlert([refused(5), refused(6), refused(7), order(2, "paid")], [], now, { windowMinutes: 10, minRefusals: 4, rate: 0.5 })).toBeUndefined();
  });

  it("a normal day raises nothing", async () => {
    const s = await buildMockScenario({});
    try {
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "cigarettes", qty: 1 }])).status).toBe("denied");
      expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).alert).toBeUndefined();
    } finally {
      s.close();
    }
  });

  it("the attack scene trips it, and the page serves the alert with the Stop shortcut", async () => {
    const scene = await buildAttackScene();
    const tb = scene.toolbox();
    try {
      for (const a of ATTACKS) await a.run(tb, scene);
      const snap = ownerSnapshot(scene.s.kitLedger.all, scene.s.signedMandate);
      expect(snap.alert).toBeDefined();
      expect(snap.alert!.refused).toBeGreaterThanOrEqual(3);
      expect(snap.alert!.refused / snap.alert!.attempts).toBeGreaterThanOrEqual(0.5);
      expect(snap.alert!.reasons.length).toBeGreaterThan(0);

      const page = new OwnerConsole({ agentName: "Kit", network: "test", decimals: 6, mandate: scene.s.signedMandate, ledger: () => scene.s.kitLedger, credentialStatus: async () => "active", stop: async () => undefined });
      const url = await page.start(0);
      try {
        const state = (await (await fetch(`${url}/api/state`)).json()) as { alert?: { refused: number } };
        expect(state.alert?.refused).toBe(snap.alert!.refused);
        const html = await (await fetch(url)).text();
        expect(html).toContain('id="alert"');
        expect(html).toContain("alertStop");
      } finally {
        page.close();
      }
    } finally {
      scene.s.close();
    }
  }, 30_000);
});
