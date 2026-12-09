/**
 * Completes a live payment whose settlement outcome was unknown (core/settlement.ts):
 *
 *   npm run reconcile -- <orderId> <txHash>
 *
 * Starts FreshMart with live adapters on MERCHANT_PORT and the agent with live adapters (same .env as
 * `npm run demo:live`). The merchant checks the transaction on chain against the order (payer, payee, token,
 * amount, order memo) and issues the receipt; the agent checks the receipt and records it. Sends no payment.
 */
import { existsSync } from "node:fs";
import { CATALOG } from "../demo/scenario.js";
import { listenMerchant } from "../src/seller/merchant.js";

if (existsSync(".env")) process.loadEnvFile(".env");
process.env.SIGNET_CLEARING ??= "1";
const [orderId, txHash] = process.argv.slice(2);
if (!orderId || !/^(0x)?[0-9a-f]{64}$/i.test(txHash ?? "")) {
  console.error("usage: npm run reconcile -- <orderId> <txHash>");
  process.exit(2);
}
const { liveBuyer, liveMerchant } = await import("../src/live.js");
const shop = liveMerchant(CATALOG);
const port = Number(process.env.MERCHANT_PORT ?? 4021);
const server = await listenMerchant(shop.app, port, "127.0.0.1");
const kit = liveBuyer();
const merchantUrl = process.env.MERCHANT_URL ?? `http://127.0.0.1:${port}`;
try {
  const r = await kit.buyer.reconcile(merchantUrl, orderId, txHash);
  if (r.status === "paid") console.log(`reconciled: receipt for ${r.receipt.orderId}, ${r.receipt.paid} ${r.receipt.asset}, tx ${r.receipt.txHash}${r.receipt.explorer ? `\n${r.receipt.explorer}` : ""}`);
  else console.log(`not reconciled: ${r.reasons.join(", ")}`);
  process.exitCode = r.status === "paid" ? 0 : 1;
} finally {
  server.close();
}
process.exit();
