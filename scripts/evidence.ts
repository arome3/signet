/**
 * EU AI Act evidence pack (voluntary; Art. 12, 14, 26) for one order of the live agent:
 *
 *   npm run evidence -- <orderId>          -> out/evidence/<orderId>.json and .md
 *   npm run evidence -- all                every order in the agent's ledger
 *
 * Reads the agent's ledger (AGENT_LEDGER_FILE), the signed mandate, and from the merchant (MERCHANT_URL)
 * the receipt proof, the clearing record and the latest witnessed checkpoint, when it has them.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fetchReceiptProof } from "../src/buyer/agent.js";
import { buildEvidencePack, evidenceMarkdown } from "../src/core/evidence.js";
import { AuditLedger } from "../src/core/ledger.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));
const arg = process.argv[2];
if (!arg) {
  console.error("usage: npm run evidence -- <orderId> | all");
  process.exit(1);
}
const ledger = new AuditLedger(process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl");
const mandate = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
const merchant = process.env.MERCHANT_URL;
const ids = arg === "all" ? [...new Set(ledger.all.map((e) => e.orderId).filter((x): x is string => !!x))] : [arg];
const get = async (path: string) => {
  if (!merchant) return undefined;
  try {
    const r = await fetch(new URL(path, merchant), { signal: AbortSignal.timeout(10_000) });
    return r.ok ? r : undefined;
  } catch {
    return undefined;
  }
};
const checkpoint = await (await get("/.well-known/signet/checkpoint"))?.text();
mkdirSync("out/evidence", { recursive: true });
for (const id of ids) {
  const receiptProof = merchant ? await fetchReceiptProof(merchant, id).catch(() => undefined) : undefined;
  const clearing = await (await get(`/orders/${id}/clearing`))?.json();
  const pack = buildEvidencePack(ledger, id, { mandate, receiptProof, clearing, checkpoint });
  writeFileSync(`out/evidence/${id}.json`, JSON.stringify(pack, null, 2));
  writeFileSync(`out/evidence/${id}.md`, evidenceMarkdown(pack));
  console.log(`out/evidence/${id}.md  (${pack.money ? "paid" : "refused"}${pack.clearing ? `, ${pack.clearing.state}` : ""}; keep until ${pack.retainUntil.slice(0, 10)})`);
}
