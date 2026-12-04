/**
 * Verifiable Intent (Mastercard/Google, draft v0.1) interop for the signed mandate.
 *
 *   npm run vi -- keys       make the three P-256 keys VI needs (issuer, owner, agent) in keys/ (0600); never printed
 *   npm run vi -- export     L1 (owner's account) + today's L2 (open checkout + payment mandates) -> out/vi/
 *   npm run vi -- verify <chain.json> [spentMinor]
 *                            VI verifier rules on {l1, l2, l3a, l3b}; prints the result
 *
 * Needs a mandate with a CIS-4 credential and the signed directory (payees).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/concordium/config.js";
import type { SignedDirectory } from "../src/core/directory.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";
import { exportVi, newViKey, verifyVi, viPublic, type ViPrivateJwk } from "../src/core/vi.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));
const KEYS = { issuer: "keys/vi-issuer.json", owner: "keys/vi-owner.json", agent: "keys/vi-agent.json" } as const;
const load = (f: string) => JSON.parse(readFileSync(f, "utf8")) as ViPrivateJwk;
const [cmd, file, spent] = process.argv.slice(2);

if (cmd === "keys") {
  mkdirSync("keys", { recursive: true });
  for (const [role, f] of Object.entries(KEYS)) {
    if (existsSync(f)) console.log(`${f} exists, kept`);
    else {
      writeFileSync(f, JSON.stringify(newViKey(`signet-${role}-1`)), { mode: 0o600 });
      chmodSync(f, 0o600);
      console.log(`${f} written (P-256, 0600)`);
    }
  }
} else if (cmd === "export") {
  const cfg = loadConfig();
  const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
  const dir = JSON.parse(readFileSync(process.env.DIRECTORY_FILE ?? "out/directory.json", "utf8")) as SignedDirectory;
  const payees = dir.directory.listings.map(({ listing }) => ({ id: listing.badge, name: listing.brand, website: `https://${listing.domain}` }));
  const e = exportVi(mandate, { network: cfg.network, issuerKey: load(KEYS.issuer), userKey: load(KEYS.owner), agentKey: load(KEYS.agent), payees });
  mkdirSync("out/vi", { recursive: true });
  writeFileSync("out/vi/l1.sdjwt", e.l1 + "\n");
  writeFileSync("out/vi/l2.sdjwt", e.l2 + "\n");
  writeFileSync("out/vi/issuer.jwk.json", JSON.stringify(viPublic(load(KEYS.issuer)), null, 2) + "\n");
  console.log(`VI L1 + L2 for ${payees.length} payees, L2 valid until ${new Date(e.exp * 1000).toISOString()} -> out/vi/`);
} else if (cmd === "verify" && file) {
  const chain = JSON.parse(readFileSync(file, "utf8")) as { l1: string; l2: string; l3a: string; l3b: string; networkAud: string; merchantAud: string };
  const issuerKey = JSON.parse(readFileSync(process.env.VI_ISSUER_JWK ?? "out/vi/issuer.jwk.json", "utf8"));
  const v = verifyVi(chain, { issuerKey, networkAud: chain.networkAud, merchantAud: chain.merchantAud, spentMinor: Number(spent ?? 0) });
  console.log(JSON.stringify(v, null, 2));
  process.exit(v.ok ? 0 : 1);
} else {
  console.error("usage: npm run vi -- keys | export | verify <chain.json> [spentMinor]");
  process.exit(1);
}
