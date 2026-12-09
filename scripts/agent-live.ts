/**
 * The Claude shopping agent on Concordium testnet: real model, real payments.
 *
 *   npm run agent:live -- "buy one sourdough loaf and one litre of whole milk from FreshMart"
 *
 * Runs FreshMart with live adapters on MERCHANT_PORT and the agent with live adapters (same .env as
 * `npm run demo:live`). Claude chooses offers from the signed directory by handle; every payment goes
 * through SignetBuyer exactly as in the scripted live runs. Two guards for an unattended run:
 *   - owner approvals are declined (no one is at a terminal), so anything outside the mandate is refused;
 *   - AGENT_RUN_CAP (default 10, in whole tokens) caps the total this run may pay, on top of the mandate.
 * Needs ANTHROPIC_API_KEY in the environment; it is never read or printed here. Writes out/agent-live-run.json
 * and out/claude-recording-live.json.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { CATALOG } from "../demo/scenario.js";
import { runClaudeAgent } from "../src/agent/claude.js";
import { recordingFrom } from "../src/agent/replay.js";
import { ShoppingToolbox } from "../src/agent/toolbox.js";
import { AutoConsent } from "../src/core/consent.js";
import type { PurchaseOutcome } from "../src/buyer/agent.js";
import { listenMerchant } from "../src/seller/merchant.js";

if (existsSync(".env")) process.loadEnvFile(".env");
process.env.SIGNET_CLEARING ??= "1";
const task = process.argv.slice(2).join(" ").trim() || "Buy one sourdough loaf and one litre of whole milk from FreshMart.";
const { liveBuyer, liveMerchant, unlockAgentKey } = await import("../src/live.js");
const shop = liveMerchant(CATALOG);
const port = Number(process.env.MERCHANT_PORT ?? 4021);
const server = await listenMerchant(shop.app, port, "127.0.0.1");
const kit = liveBuyer({ consent: new AutoConsent(false) });
await unlockAgentKey(kit.agentKey).catch((e) => (server.close(), Promise.reject(e)));

// The run's own cap: the total of what a purchase asks, at the directory's signed prices.
const decimals = 6;
const cap = BigInt(Math.round(Number(process.env.AGENT_RUN_CAP ?? 10) * 10 ** decimals));
let paidSoFar = 0n;
const purchase = kit.buyer.purchase.bind(kit.buyer);
kit.buyer.purchase = async (url: string, items: { sku: string; qty: number }[]): Promise<PurchaseOutcome> => {
  const listing = kit.directory.directory.listings.find((l) => l.listing.endpoint === url)?.listing;
  const total = items.reduce((t, i) => t + BigInt(listing?.items.find((x) => x.sku === i.sku)?.unitPrice ?? "0") * BigInt(i.qty), 0n);
  if (!listing || total === 0n || paidSoFar + total > cap) return { status: "denied", stage: "mandate", reasons: [!listing ? "merchant_not_listed" : "run_cap_exceeded"] };
  const o = await purchase(url, items);
  if (o.status === "paid") paidSoFar += BigInt(o.receipt.paid);
  return o;
};

const tb = new ShoppingToolbox({ buyer: kit.buyer, directory: kit.directory, web: { pages: [], inbox: [] }, ledger: kit.ledger, actor: kit.badge, decimals });
console.log(`task: ${task}\nrun cap: ${process.env.AGENT_RUN_CAP ?? 10} ${kit.mandate.mandate.asset}\n`);
try {
  const run = await runClaudeAgent(tb, task, { onText: (t) => console.log(`claude: ${t.replace(/\n+/g, " ").slice(0, 400)}\n`) });
  for (const c of run.toolCalls) console.log(`tool ${c.tool} ${JSON.stringify(c.input)}`);
  for (const r of tb.results) console.log(`${r.outcome.toUpperCase()} ${r.shop}: ${r.items.map((i) => `${i.qty}x ${i.title}`).join(", ")} ${r.paid ? `${r.paid}, tx ${r.txHash}` : `(${r.stage}: ${r.reasons?.join(", ")})`}`);
  console.log(`\n${run.model}, ${run.turns} turns${run.costUsd !== undefined ? `, $${run.costUsd.toFixed(3)}` : ""}${run.denied.length ? `, denied tools: ${run.denied.join(", ")}` : ""}\n\n${run.summary}`);
  mkdirSync("out", { recursive: true });
  writeFileSync("out/agent-live-run.json", JSON.stringify({ task, network: kit.cfg.network, ...run, results: tb.results }, null, 2));
  writeFileSync("out/claude-recording-live.json", JSON.stringify(recordingFrom(run, tb, task), null, 2) + "\n");
} finally {
  server.close();
}
process.exit(0);
