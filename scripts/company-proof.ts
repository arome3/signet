/**
 * The merchant proves its company once: legalName and legalCountry from its Global FinReg account
 * credential, bound to its badge. Anchors the request (CCDVRA) from MERCHANT_WALLET_FILE, opens a local
 * page where the merchant answers in the Concordium Browser Wallet holding that account, checks the
 * presentation on chain (CCDVAA audit anchor), and writes COMPANY_PROOF_FILE (default
 * out/company-proof.json), which the merchant serves at /.well-known/signet-company. No key material.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { grpcClient, loadConfig, loadWalletExport } from "../src/concordium/config.js";
import { ConcordiumPresentationChecker, ConcordiumProofRequester } from "../src/concordium/proofs.js";
import { ConcordiumRegistry } from "../src/concordium/registry.js";
import { checkCompanyProof, companySpec, type CompanyProof } from "../src/core/proofs.js";
import { businessIssuers } from "../src/live.js";
import { BrowserWalletPage } from "../src/owner/wallet-page.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string): string => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));

const cfg = loadConfig();
const grpc = grpcClient(cfg);
const merchant = loadWalletExport(need("MERCHANT_WALLET_FILE"));
const badge = need("MERCHANT_BADGE");
const file = process.env.COMPANY_PROOF_FILE ?? "out/company-proof.json";
const issuers = businessIssuers(cfg.network);

const request = await new ConcordiumProofRequester(cfg, grpc, merchant).create(companySpec(badge, need("MERCHANT_DOMAIN"), issuers));
console.log("Request anchored (CCDVRA).");
const page = new BrowserWalletPage({ port: Number(process.env.OWNER_PAGE_PORT ?? 4031) });
const presentation = await page.present(request, {
  title: "Prove your company to buyers' agents",
  text: `${need("MERCHANT_NAME")} (${badge}) proves its legal name and country from its company identity. These two attributes are revealed to every buyer; nothing else is.`,
});
page.close();
if (!presentation) (console.error("Declined or timed out."), process.exit(1));

const proof: CompanyProof = { v: 1, badge, request, presentation };
const verdict = await new ConcordiumRegistry(cfg, grpc).check(badge);
const check = await checkCompanyProof(proof, { badge, accounts: [verdict.owner, verdict.agentWallet], businessIssuers: issuers }, new ConcordiumPresentationChecker(cfg, grpc, merchant));
if (!check.ok) (console.error(`Company proof refused: ${check.issues.join(", ")}`), process.exit(1));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(proof, null, 2) + "\n");
console.log(`Proven: ${check.legalName} (${check.legalCountry}), issuer IdP ${check.issuer}. Wrote ${file}.`);
process.exit(0);
