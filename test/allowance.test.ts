import { describe, expect, it } from "vitest";
import { assetIssueOf, formatAmount } from "../src/concordium/asset.js";
import { ALLOWANCE_MEMO_PREFIX, planAllowance } from "../src/core/allowance.js";
import { mandateHash, parseMandate } from "../src/core/mandate.js";
import { encodeMemo } from "../src/core/memo.js";

const mandate = parseMandate({
  version: 1,
  agent: "AgentBadge1",
  owner: "OwnerAccount1",
  asset: "EUDemo",
  perPaymentLimit: "5000000",
  dailyLimit: "20000000",
  hardLimit: "50000000",
  validUntil: "2099-01-01T00:00:00Z",
});
const now = new Date("2026-11-16T12:00:00Z");

describe("allowance account (testnet hard cap)", () => {
  it("tops the agent up to the daily limit, never more", () => {
    const p = planAllowance(mandate, 4_300_000n, { now });
    expect(p).toMatchObject({ target: 20_000_000n, topUp: 15_700_000n, reason: "top_up" });
    expect(p.memo).toBe(ALLOWANCE_MEMO_PREFIX + mandateHash(mandate));
    expect(encodeMemo(p.memo).length).toBeLessThanOrEqual(256);
  });

  it("sends nothing when the balance already covers the target", () => {
    expect(planAllowance(mandate, 20_000_000n, { now })).toMatchObject({ topUp: 0n, reason: "at_or_above_target" });
    expect(planAllowance(mandate, 99_000_000n, { now }).topUp).toBe(0n);
  });

  it("accepts a lower target but refuses one above the daily limit", () => {
    expect(planAllowance(mandate, 0n, { now, target: 5_000_000n }).topUp).toBe(5_000_000n);
    expect(() => planAllowance(mandate, 0n, { now, target: 20_000_001n })).toThrow(/exceeds the mandate's daily limit/);
    expect(() => planAllowance(mandate, 0n, { now, target: -1n })).toThrow(/negative/);
  });

  it("funds nothing for a mandate that is expired or not yet in force", () => {
    const expired = parseMandate({ ...mandate, validUntil: "2026-01-01T00:00:00Z" });
    const future = parseMandate({ ...mandate, validFrom: "2027-01-01T00:00:00Z" });
    expect(planAllowance(expired, 0n, { now })).toMatchObject({ topUp: 0n, reason: "mandate_not_in_force" });
    expect(planAllowance(future, 0n, { now })).toMatchObject({ topUp: 0n, reason: "mandate_not_in_force" });
  });
});

describe("payment asset rules", () => {
  it("maps the token's refusals to Signet reasons and fails closed on anything else", () => {
    expect(assetIssueOf({ code: "NOT_ALLOWED" })).toBe("asset_not_allowed");
    expect(assetIssueOf({ code: "PAUSED" })).toBe("asset_paused");
    expect(assetIssueOf({ code: "INSUFFICIENT_FUNDS" })).toBe("asset_insufficient_funds");
    expect(assetIssueOf({ code: "INVALID_TOKEN_AMOUNT" })).toBe("asset_invalid_amount");
    expect(assetIssueOf(new Error("ECONNRESET"))).toBe("asset_unverifiable");
  });

  it("formats atomic amounts with the token's decimals", () => {
    expect(formatAmount(4_300_000n, 6, "EUDemo")).toBe("4.30 EUDemo");
    expect(formatAmount(20_000_000n, 6, "CCD")).toBe("20.00 CCD");
    expect(formatAmount(1n, 6, "EURQ")).toBe("0.000001 EURQ");
    expect(formatAmount(-1_500_000n, 6, "CCD")).toBe("-1.50 CCD");
  });
});
