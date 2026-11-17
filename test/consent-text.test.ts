import { describe, expect, it } from "vitest";
import { consentText } from "../src/core/consent.js";
import type { ConsentRequest } from "../src/core/types.js";

const base: ConsentRequest = { orderId: "ord_1", orderHash: "h", agent: "AGENT", owner: "OWNER", merchantBadge: "SHOP", merchantName: "FreshMart", amount: 3_200_000n, asset: "CCD", summary: "1 x eggs not delivered", reasons: ["delivery_shortfall"] };

describe("approval text", () => {
  it("a refund request asks for money back; it never reads as a payment", () => {
    const t = consentText(base);
    expect(t).toBe("I approve my agent AGENT asking FreshMart (SHOP) to refund 3.2 CCD for order ord_1: 1 x eggs not delivered.");
    expect(t).not.toContain("paying");
  });
  it("a payment approval names the amount, merchant and reason", () => {
    const t = consentText({ ...base, amount: 22_400_000n, summary: "7x eggs", reasons: ["per_payment_limit_exceeded"] });
    expect(t).toContain("paying 22.4 CCD to FreshMart (SHOP)");
  });
});
