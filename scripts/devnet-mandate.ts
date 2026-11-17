/**
 * The owner's mandate for the devnet lock demo, signed by the devnet owner account (keys/devnet-owner.export),
 * in a protocol-level token (locks are PLT-only). Writes out/devnet/mandate.signed.json for devnet/lock.ts:
 *
 *   npm run devnet:mandate                      IMT (6 decimals), limits 20 / 50 / 200, valid 30 days
 *   DEVNET_TOKEN=tDKK npm run devnet:mandate    tDKK (2 decimals)
 *   cd devnet && SIGNET_MANDATE=../out/devnet/mandate.signed.json npx tsx lock.ts plan
 *
 * Devnet has no Agent Registry instance, so the mandate's agent is the devnet agent account itself
 * ("devnet-account:<address>"). Prints addresses and the mandate hash only, never keys.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { loadWalletExport } from "../src/concordium/config.js";
import { ConcordiumAccountProver } from "../src/concordium/account.js";
import { mandateHash, parseMandate, signMandate } from "../src/core/mandate.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const owner = loadWalletExport(process.env.DEVNET_OWNER_WALLET_FILE ?? "keys/devnet-owner.export");
const agent = loadWalletExport(process.env.DEVNET_AGENT_WALLET_FILE ?? "keys/devnet-agent.export");
const merchant = loadWalletExport(process.env.DEVNET_MERCHANT_WALLET_FILE ?? "keys/devnet-merchant.export");
const token = process.env.DEVNET_TOKEN ?? "IMT";
const decimals = token === "tDKK" ? 2 : 6;
const units = (n: number) => (BigInt(n) * 10n ** BigInt(decimals)).toString();

const mandate = parseMandate({
  version: 1,
  agent: `devnet-account:${agent.address}`,
  owner: owner.address,
  asset: token,
  perPaymentLimit: units(20),
  dailyLimit: units(50),
  hardLimit: units(200),
  allowedCategories: [],
  blockedCategories: ["tobacco"],
  consentCategories: [],
  merchantPolicy: { requireVerifiedBadge: false, requireBusinessOwner: false, allowlist: [`devnet-account:${merchant.address}`] },
  validUntil: new Date(Date.now() + 30 * 86_400_000).toISOString(),
});
const signed = await signMandate(mandate, new ConcordiumAccountProver(owner));
mkdirSync("out/devnet", { recursive: true });
writeFileSync("out/devnet/mandate.signed.json", JSON.stringify(signed, null, 2) + "\n");
console.log(`Devnet mandate in ${token}: owner ${owner.address}, agent ${agent.address}, merchant ${merchant.address}`);
console.log(`hash ${mandateHash(mandate)} -> out/devnet/mandate.signed.json`);
