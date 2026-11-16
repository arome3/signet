/**
 * AP2 v0.2 interop for the signed mandate.
 *
 *   npm run ap2 -- export        today's AP2 open checkout + payment mandates (SD-JWT), signed by the owner's
 *                                CIS-4 registry issuer key, payees from the signed directory -> out/ap2/
 *   npm run ap2 -- verify <file> [spentMinor]
 *                                AP2 verifier rules on a closed payment-mandate chain (issuer key read from
 *                                the registry on chain); prints the result
 *
 * Needs a mandate with a CIS-4 credential (npm run credential -- init / holder; mandate:sign).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CIS4Contract } from "@concordium/web-sdk";
import { contractAddress } from "../src/concordium/credential.js";
import { grpcClient, loadConfig } from "../src/concordium/config.js";
import { exportAp2, verifyAp2Payment } from "../src/core/ap2.js";
import type { SignedDirectory } from "../src/core/directory.js";
import type { HolderKey } from "../src/core/credential.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));
const cfg = loadConfig();
const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
if (!mandate.credential) {
  console.error("the signed mandate names no CIS-4 credential; see npm run credential");
  process.exit(1);
}
const [cmd, file, spent] = process.argv.slice(2);

if (cmd === "export") {
  const issuer = JSON.parse(readFileSync(process.env.CREDENTIAL_ISSUER_KEY_FILE ?? "keys/credential-issuer.json", "utf8")) as HolderKey;
  const dir = JSON.parse(readFileSync(process.env.DIRECTORY_FILE ?? "out/directory.json", "utf8")) as SignedDirectory;
  const payees = dir.directory.listings.map(({ listing }) => ({ id: listing.badge, name: listing.brand, website: `https://${listing.domain}` }));
  const e = exportAp2(mandate, { network: cfg.network, issuerSeed: issuer.privateKey, payees });
  mkdirSync("out/ap2", { recursive: true });
  writeFileSync("out/ap2/checkout-open.sdjwt", e.checkout + "\n");
  writeFileSync("out/ap2/payment-open.sdjwt", e.payment + "\n");
  console.log(`AP2 open mandates for ${payees.length} payees, valid until ${new Date(e.exp * 1000).toISOString()} -> out/ap2/`);
} else if (cmd === "verify" && file) {
  const grpc = grpcClient(cfg);
  const registry = await CIS4Contract.create(grpc, contractAddress(mandate.credential.registry));
  const issuerKeyHex = await registry.issuer();
  const chain = readFileSync(file, "utf8").trim();
  const v = verifyAp2Payment(chain, { issuerKeyHex, aud: need("MERCHANT_BADGE"), spentMinor: Number(spent ?? 0) });
  console.log(JSON.stringify(v, null, 2));
  process.exit(v.ok ? 0 : 1);
} else {
  console.error("usage: npm run ap2 -- export | verify <file> [spentMinor]");
  process.exit(1);
}
