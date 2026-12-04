import { describe, expect, it } from "vitest";
import { mandateHash, type Mandate } from "../src/core/mandate.js";
import { compileLock } from "../src/core/plock.js";

// Synthetic account addresses (50 Base58 characters; format only).
const OWNER = "4" + "o".repeat(44) + "owner";
const AGENT = "4" + "a".repeat(44) + "Agent";
const MERCHANT = "4" + "m".repeat(41) + "Merchant";

const NOW = new Date("2026-11-17T12:00:00Z");

const mandate = (over: Partial<Mandate> = {}): Mandate => ({
  version: 1,
  agent: "JyP9UZpX6xg9W7Gmpi1ie",
  owner: OWNER,
  asset: "tDKK",
  perPaymentLimit: "2000",
  dailyLimit: "5000",
  hardLimit: "20000",
  allowedCategories: [],
  blockedCategories: [],
  consentCategories: [],
  merchantPolicy: { requireVerifiedBadge: true, requireBusinessOwner: false, allowlist: [] },
  validUntil: "2026-12-31T00:00:00Z",
  ...over,
});

const base = (over: Partial<Parameters<typeof compileLock>[0]> = {}) =>
  compileLock({ mandate: mandate(), agentAccount: AGENT, merchantAccounts: [MERCHANT], amount: 10000n, now: NOW, ...over });

describe("mandate -> protocol-level lock compiler", () => {
  it("maps a valid mandate to a simpleV0 spec: owner funds/releases/cancels, agent only sends", () => {
    const { issues, spec } = base();
    expect(issues).toEqual([]);
    expect(spec).toMatchObject({
      variant: "simpleV0",
      token: "tDKK",
      recipients: [MERCHANT],
      amount: "10000",
      expiry: "2026-12-31T00:00:00.000Z",
      expiryEpochSeconds: Date.parse("2026-12-31T00:00:00Z") / 1000,
      owner: OWNER,
      agent: AGENT,
      keepAlive: true,
    });
    expect(spec!.grants).toEqual([
      { account: OWNER, roles: ["fund", "release", "cancel"] },
      { account: AGENT, roles: ["send"] },
    ]);
    expect(spec!.metadata.signet.mandate).toBe(mandateHash(mandate()));
  });

  it("accepts a signed mandate envelope", () => {
    const { issues } = compileLock({
      mandate: { mandate: mandate(), ownerSignature: { account: OWNER } },
      agentAccount: AGENT,
      merchantAccounts: [MERCHANT],
      amount: "1",
      now: NOW,
    });
    expect(issues).toEqual([]);
  });

  it("uses an earlier requested expiry", () => {
    const { spec } = base({ expiry: "2026-11-24T00:00:00Z" });
    expect(spec!.expiry).toBe("2026-11-24T00:00:00.000Z");
  });

  it("refuses CCD: locks are PLT-only", () => {
    const r = compileLock({ mandate: mandate({ asset: "CCD" }), agentAccount: AGENT, merchantAccounts: [MERCHANT], amount: 1n, now: NOW });
    expect(r.spec).toBeUndefined();
    expect(r.issues).toContain("lock_asset_ccd_not_plt");
  });

  it("refuses empty recipients (never 'any')", () => {
    const r = base({ merchantAccounts: [] });
    expect(r.spec).toBeUndefined();
    expect(r.issues).toContain("lock_no_recipients");
  });

  it("refuses recipients that would let funds escape the lock: the agent itself, the owner, non-accounts", () => {
    expect(base({ merchantAccounts: [AGENT] }).issues).toContain("lock_recipient_is_agent");
    expect(base({ merchantAccounts: [OWNER] }).issues).toContain("lock_recipient_is_owner");
    expect(base({ merchantAccounts: ["JyP9WsMGk7XNjLG1b5fNv"] }).issues).toContain("lock_recipient_not_account:JyP9WsMGk7XNjLG1b5fNv");
  });

  it("refuses amount above the mandate's hardLimit, zero, or malformed", () => {
    expect(base({ amount: 20000n }).issues).toEqual([]);
    expect(base({ amount: 20001n }).issues).toContain("lock_amount_over_hard_limit");
    expect(base({ amount: 0n }).issues).toContain("lock_amount_not_positive");
    expect(base({ amount: "1.5" }).issues).toContain("lock_amount_malformed");
  });

  it("refuses an expiry in the past (including an expired mandate)", () => {
    expect(base({ expiry: "2026-11-01T00:00:00Z" }).issues).toContain("lock_expiry_in_past");
    expect(compileLock({ mandate: mandate({ validUntil: "2026-11-01T00:00:00Z" }), agentAccount: AGENT, merchantAccounts: [MERCHANT], amount: 1n, now: NOW }).issues).toContain(
      "lock_expiry_in_past",
    );
  });

  it("refuses an expiry after the mandate's validUntil instead of clamping it", () => {
    const r = base({ expiry: "2027-06-01T00:00:00Z" });
    expect(r.spec).toBeUndefined();
    expect(r.issues).toContain("lock_expiry_after_mandate");
  });

  it("refuses a lock longer than the chain's maximum duration", () => {
    expect(base({ maxDurationSeconds: 7 * 24 * 3600 }).issues).toContain("lock_duration_too_long");
    expect(base({ maxDurationSeconds: 90 * 24 * 3600 }).issues).toEqual([]);
  });

  it("refuses a mandate not yet in force, an agent that is the owner, and malformed input", () => {
    expect(compileLock({ mandate: mandate({ validFrom: "2026-12-01T00:00:00Z" }), agentAccount: AGENT, merchantAccounts: [MERCHANT], amount: 1n, now: NOW }).issues).toContain(
      "mandate_not_yet_valid",
    );
    expect(base({ agentAccount: OWNER }).issues).toContain("lock_agent_is_owner");
    expect(compileLock({ mandate: { nope: true }, agentAccount: AGENT, merchantAccounts: [MERCHANT], amount: 1n, now: NOW }).issues).toEqual(["mandate_malformed"]);
  });
});
