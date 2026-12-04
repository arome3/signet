/**
 * The owner page: the agent's allowance, the Stop switch, and every order with its evidence pack.
 *
 *   npm run owner -- --live  testnet, read-only beside a separate agent process: reads out/agent-ledger.jsonl and the signed mandate; Stop and Resume
 *                            revoke and restore the mandate's CIS-4 credential, signed with OWNER_WALLET_FILE
 *
 * Serves http://127.0.0.1:4040 (OWNER_CONSOLE_PORT). Loopback only; no keys are sent to the page.
 */
import { existsSync } from "node:fs";
import { AuditLedger } from "../src/core/ledger.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";
import { OwnerConsole, type OwnerBackend } from "../src/owner/console.js";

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
  const sw = ref ? new ConcordiumStopSwitch(grpc, mandate.mandate.owner, ref, owner?.signer) : undefined;
  const ledgerFile = process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl";
  return {
    agentName: process.env.AGENT_NAME ?? "Your agent",
    network: `Concordium ${cfg.network}`,
    decimals: 6,
    mandate,
    ledger: () => new AuditLedger(existsSync(ledgerFile) ? ledgerFile : undefined),
    explorer: (tx) => explorerTx(cfg, tx),
    verifierUrl: process.env.SIGNET_VERIFIER_URL,
    credentialStatus: async () => (sw ? sw.status() : ref ? "unverifiable" : "none"),
    stop: sw && owner ? () => sw.stop() : undefined,
    resume: sw && owner ? () => sw.resume() : undefined,
    walletTx: sw ? { plan: (k) => sw.plan(k), settle: (k, tx) => sw.settle(k, tx) } : undefined,
  };
}

if (!live) {
  console.error("Offline, the owner page is part of the app: npm run app");
  process.exit(1);
}
const backend = await liveBackend();
const url = await new OwnerConsole(backend).start(port);
console.log(`Owner page (${backend.network}): ${url}`);
