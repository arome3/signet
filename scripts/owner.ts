/**
 * The owner page: the agent's allowance, the Stop switch, and every order with its evidence pack.
 *
 *   npm run owner            offline: a mock Concordium with Kit's demo orders; Stop and Resume work
 *   npm run owner -- --live  testnet: reads out/agent-ledger.jsonl and the signed mandate; Stop and Resume
 *                            revoke and restore the mandate's CIS-4 credential, signed with OWNER_WALLET_FILE
 *
 * Serves http://127.0.0.1:4040 (OWNER_CONSOLE_PORT). Loopback only; no keys are sent to the page.
 */
import { existsSync } from "node:fs";
import { AuditLedger } from "../src/core/ledger.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";
import { OwnerConsole, type OwnerBackend } from "../src/owner/console.js";
import { buildMockScenario, SHORT_DELIVERY_STEP, STEPS } from "../demo/scenario.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const port = Number(process.env.OWNER_CONSOLE_PORT ?? 4040);
const live = process.argv.includes("--live");

async function liveBackend(): Promise<OwnerBackend> {
  const { explorerTx, grpcClient, loadConfig, loadWalletExport } = await import("../src/concordium/config.js");
  const { ConcordiumStopSwitch } = await import("../src/concordium/stop.js");
  const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));
  const cfg = loadConfig();
  const grpc = grpcClient(cfg);
  const mandate = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
  const ref = mandate.mandate.credential;
  const owner = process.env.OWNER_WALLET_FILE ? loadWalletExport(process.env.OWNER_WALLET_FILE) : undefined;
  const sw = ref && owner ? new ConcordiumStopSwitch(grpc, owner, ref) : undefined;
  const ledgerFile = process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl";
  return {
    agentName: process.env.AGENT_NAME ?? "Your agent",
    network: `Concordium ${cfg.network}`,
    decimals: 6,
    mandate,
    ledger: () => new AuditLedger(existsSync(ledgerFile) ? ledgerFile : undefined),
    explorer: (tx) => explorerTx(cfg, tx),
    credentialStatus: async () => (sw ? sw.status() : ref ? "unverifiable" : "none"),
    stop: sw ? () => sw.stop() : undefined,
    resume: sw ? () => sw.resume() : undefined,
  };
}

async function mockBackend(): Promise<OwnerBackend> {
  const s = await buildMockScenario({ walletProofs: true, credential: true, spendProof: true, clearing: { shortDeliver: ["eggs"] }, signedOffers: true });
  // Kit's day so far: the offline demo's orders (paid, approved, blocked, refused, refunded).
  for (const step of [...STEPS, SHORT_DELIVERY_STEP]) await step.run(s);
  const reader = s.world.credentialReader();
  const ref = s.signedMandate.mandate.credential!;
  return {
    agentName: "Kit",
    network: "Offline demo · mock Concordium",
    decimals: 6,
    mandate: s.signedMandate,
    ledger: () => s.kitLedger,
    credentialStatus: async () => (await reader.status(ref.registry, ref.holderKey)) ?? "unverifiable",
    stop: async () => (s.stopKit(), undefined),
    resume: async () => (s.restoreKit(), undefined),
    demoPurchase: async () => {
      const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
      return o.status === "paid" ? "FreshMart accepted: bread paid." : `Refused at the ${o.stage}: ${o.reasons.join(", ")}.`;
    },
  };
}

const backend = live ? await liveBackend() : await mockBackend();
const url = await new OwnerConsole(backend).start(port);
console.log(`Owner page (${backend.network}): ${url}`);
