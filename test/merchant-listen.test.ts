import express from "express";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { listenMerchant, MERCHANT_MAX_HEADER_BYTES } from "../src/seller/merchant.js";

/**
 * A payment the owner approved in the Concordium ID app carries the anchored request and the ZK presentation
 * in X-SIGNET-CONSENT, next to the x402 payment, badge proof and mandate. Together that passed Node's default
 * 16 KB header limit (the first live ID App approval was refused with 431). The merchant listens with a larger,
 * still bounded, limit.
 */
describe("merchant listener", () => {
  const start = async () => {
    const app = express().get("/ping", (_q, r) => void r.send("ok"));
    const server = await listenMerchant(app, 0, "127.0.0.1");
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping` };
  };

  it("takes a paid request whose approval header is past Node's default 16 KB", async () => {
    const { server, url } = await start();
    try {
      const r = await fetch(url, { headers: { "x-signet-consent": "a".repeat(40_000) } });
      expect(r.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it("still refuses headers past its own bound", async () => {
    const { server, url } = await start();
    try {
      const r = await fetch(url, { headers: { "x-signet-consent": "a".repeat(MERCHANT_MAX_HEADER_BYTES + 1) } });
      expect(r.status).toBe(431);
    } finally {
      server.close();
    }
  });
});
