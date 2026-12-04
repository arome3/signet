import { describe, expect, it } from "vitest";
import { demoShortDelivery } from "../src/live.js";
import type { Order } from "../src/core/protocol.js";

const order: Order = { id: "o", merchant: "m", lines: [{ sku: "eggs", name: "Eggs", qty: 2, unitPrice: "1", category: "food" }, { sku: "milk", name: "Milk", qty: 1, unitPrice: "1", category: "food" }], total: "3", asset: "CCD", categories: ["food"], createdAt: "t" };

describe("live demo short delivery", () => {
  it("is off unless a SKU is named", () => expect(demoShortDelivery(undefined)).toBeUndefined());
  it("hands over one unit fewer of the named SKU only", () => {
    expect(demoShortDelivery("eggs")!(order)).toEqual([{ sku: "eggs", qty: 1 }, { sku: "milk", qty: 1 }]);
  });
});

describe("company proof issuers", () => {
  it("default to Global FinReg's index on each network", async () => {
    const { businessIssuers } = await import("../src/live.js");
    expect(businessIssuers("mainnet", {})).toEqual([3]);
    expect(businessIssuers("testnet", {})).toEqual([4]);
    expect(businessIssuers("mainnet", { BUSINESS_IDP_INDICES: "3,7" })).toEqual([3, 7]);
  });
});
