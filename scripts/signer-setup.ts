/**
 * npm run signer:setup — move the agent's key into Concordium's ccd-signer (CCD Agent Kit) in one go.
 *
 * Finds the kit (and a Node new enough for it), sets up its encrypted storage, imports the agent's key from
 * AGENT_WALLET_FILE, reads the account's keys from chain, and points .env at the signer. Each step that is
 * already done is skipped, so it is safe to run again. Passwords are typed into the kit's own prompts, never
 * into Signet. Nothing is sent on chain. Afterwards: npm run ccd-signer:check.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { AccountAddress } from "@concordium/web-sdk";
import { signerEnv } from "../src/concordium/ccd-signer.js";
import { grpcClient, loadConfig } from "../src/concordium/config.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const MIN_NODE = [22, 23, 4];
const say = (s: string) => console.log(s);
const fail = (s: string): never => {
  console.error(`\n${s}`);
  process.exit(1);
};

const version = (v: string) => v.replace(/^v/, "").split(".").map(Number);
const atLeast = (v: number[], min: number[]) => {
  for (let i = 0; i < 3; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i];
  return true;
};

/** A folder holding ccd-config-manager and ccd-signer-mcp, run by a Node >= 22.23.4 (its own, or the one on PATH). */
function findKit(): { dir: string; node: string } | undefined {
  const dirs: string[] = [];
  const mcp = process.env.CCD_SIGNER_MCP_BIN;
  if (mcp && isAbsolute(mcp)) dirs.push(dirname(mcp));
  const nvm = join(homedir(), ".nvm", "versions", "node");
  if (existsSync(nvm))
    dirs.push(
      ...readdirSync(nvm)
        .sort((a, b) => (atLeast(version(a), version(b)) ? -1 : 1))
        .map((v) => join(nvm, v, "bin")),
    );
  dirs.push(...(process.env.PATH ?? "").split(delimiter).filter(Boolean));
  for (const dir of dirs) {
    if (!existsSync(join(dir, "ccd-config-manager")) || !existsSync(join(dir, "ccd-signer-mcp"))) continue;
    try {
      const node = execFileSync("node", ["-v"], { env: signerEnv(join(dir, "ccd-signer-mcp")), encoding: "utf8" }).trim();
      if (atLeast(version(node), MIN_NODE)) return { dir, node };
    } catch {
      /* try the next one */
    }
  }
  return undefined;
}

const kit = findKit();
if (!kit)
  fail(
    "The CCD Agent Kit is not installed with a Node new enough for it (22.23.4 or later). Install it, then run this again:\n" +
      "  nvm install 24 && nvm exec 24 npm install --global @ccd-agent-kit/ccd-config-manager @ccd-agent-kit/ccd-signer\n" +
      "(macOS: if the native build fails with 'memory' file not found, put SDKROOT=\"$(xcrun --show-sdk-path)\" in front.)",
  );
const { dir, node } = kit!;
const cm = join(dir, "ccd-config-manager");
const mcpBin = join(dir, "ccd-signer-mcp");
say(`1. CCD Agent Kit: ${dir} (Node ${node})`);

const cmJson = (args: string[]) => JSON.parse(execFileSync(cm, args, { env: signerEnv(cm), encoding: "utf8" })) as any;
const cmText = (args: string[]) => execFileSync(cm, args, { env: signerEnv(cm), encoding: "utf8" });
/** Runs the kit with this terminal attached, for its own password prompts. */
const cmAttached = (args: string[]) => {
  if (!process.stdin.isTTY) fail(`This step asks for a password: run npm run signer:setup in a terminal.`);
  const r = spawnSync(cm, args, { stdio: "inherit", env: signerEnv(cm) });
  if (r.status !== 0) fail(`ccd-config-manager ${args.slice(0, 2).join(" ")} did not finish; nothing else was changed. Run this again to continue.`);
};

// 2. The agent's account and the keys it has on chain.
const cfg = loadConfig();
const walletFile = process.env.AGENT_WALLET_FILE;
const fromFile = walletFile && existsSync(walletFile) ? (JSON.parse(readFileSync(walletFile, "utf8")) as { value?: { address?: string } }).value?.address : undefined;
const account = process.env.AGENT_ACCOUNT ?? fromFile;
if (!account) fail("Set AGENT_WALLET_FILE (the agent's wallet export) or AGENT_ACCOUNT in .env.");
const info: any = await grpcClient(cfg).getAccountInfo(AccountAddress.fromBase58(account!));
const chainKeys = new Set<string>(
  Object.values<any>(info.accountCredentials).flatMap((c) => Object.values<any>(c.value.contents.credentialPublicKeys.keys).map((k) => String(k.verifyKey).toLowerCase())),
);
say(`2. Agent account ${account} on ${cfg.network}: ${chainKeys.size} key(s) on chain`);

// 3. Encrypted storage for software keys.
const storage = cmJson(["storage", "list"])?.backends?.["encrypted-file"];
if (storage && /^(locked|unlocked|ready)$/.test(String(storage.readiness))) say("3. Encrypted key storage: already set up");
else {
  say("3. Encrypted key storage: setting it up. Choose a password for it (the kit asks; Signet never sees it).");
  cmAttached(["storage", "init", "--storage", "encrypted-file"]);
}

// 4. The agent's key in the signer.
const held = new Set<string>((cmJson(["signing-key", "list"])?.signingKeys ?? []).map((k: { keyRef?: string }) => String(k.keyRef ?? "").replace(/^ed25519:/, "").toLowerCase()));
if ([...chainKeys].some((k) => held.has(k))) say("4. Agent key: already in ccd-signer");
else {
  if (!walletFile || !existsSync(walletFile)) fail("4. The agent's key is not in ccd-signer yet and AGENT_WALLET_FILE is not set, so there is nothing to import.");
  say(`4. Agent key: importing from ${walletFile}. Enter the storage password when the kit asks.`);
  cmAttached(["signing-key", "import", "--backend", "software", "--file", walletFile!, "--label", "signet-agent"]);
  const now = new Set<string>((cmJson(["signing-key", "list"])?.signingKeys ?? []).map((k: { keyRef?: string }) => String(k.keyRef ?? "").replace(/^ed25519:/, "").toLowerCase()));
  if (![...chainKeys].some((k) => now.has(k))) fail("4. The imported key is not one of the account's keys on chain; check AGENT_WALLET_FILE.");
}

// 5. The account's public keys, as the signer checks them (read from chain; no password).
cmText(["account", "credentials", "refresh", "--address", account!, "--network", cfg.network]);
say(`5. Account keys read from chain for ${cfg.network}`);

// 6. .env: sign with ccd-signer from now on (backed up first).
const want: Record<string, string> = { AGENT_SIGNER: "ccd-signer", AGENT_ACCOUNT: account!, CCD_SIGNER_MCP_BIN: mcpBin };
const lines = existsSync(".env") ? readFileSync(".env", "utf8").split("\n") : [];
const changed = Object.entries(want).filter(([k, v]) => !lines.some((l) => l === `${k}=${v}`));
if (!changed.length) say("6. .env: already set to sign with ccd-signer");
else {
  mkdirSync("out", { recursive: true });
  if (existsSync(".env")) copyFileSync(".env", `out/.env.bak-signer-setup-${Date.now()}`);
  const keys = new Set(changed.map(([k]) => k));
  const kept = lines.filter((l) => !keys.has(l.split("=")[0]));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  writeFileSync(".env", [...kept, "", "# Agent key in Concordium's ccd-signer (npm run signer:setup). Remove these lines to use AGENT_WALLET_FILE again.", ...changed.map(([k, v]) => `${k}=${v}`), ""].join("\n"));
  say(`6. .env: set ${changed.map(([k]) => k).join(", ")} (previous .env backed up in out/)`);
}

say(
  "\nDone. Next: npm run ccd-signer:check (signs a test message and an unsent payment; it asks for the storage password to unlock).\n" +
    `Once that passes, ${walletFile ?? "the wallet export"} is no longer needed by Signet; keep a copy offline as the backup.`,
);
process.exit(0);
