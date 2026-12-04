/**
 * Signet as one app: merchant, agent and owner page together. Give the agent a task on the page; approve
 * on the page in your wallet; press Stop; read every order's evidence.
 *
 *   npm run app             offline, on a mock Concordium (no keys, no network)
 *   npm run app -- --live   Concordium testnet (needs the .env of `npm run demo:live`)
 *
 * Owner page: http://127.0.0.1:4040 (OWNER_CONSOLE_PORT). Loopback only.
 * Merchant console: http://127.0.0.1:4041 (MERCHANT_CONSOLE_PORT, default owner port + 1). Read-only.
 */
import { existsSync } from "node:fs";
import { liveApp, mockApp } from "../src/app/app.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const port = Number(process.env.OWNER_CONSOLE_PORT ?? 4040);
const live = process.argv.includes("--live");
const app = live ? await liveApp(port) : await mockApp(port);
console.log(`Signet (${app.backend.network})\nOwner page: ${app.url}\nMerchant console: ${app.merchant.url}`);
if (live && !existsSync(process.env.OWNER_WALLET_BUNDLE ?? "dist/owner/owner-wallet.js")) console.log("To sign Stop in your wallet, build the page's wallet helper first: npm run web:owner");
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (app.close(), process.exit(0)));
