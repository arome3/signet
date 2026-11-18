/**
 * External (EVM) agent on Concordium testnet through CIS-8, the External Key Registry. Never sends a
 * transaction: it builds, signs with the agent's EVM key where CIS-8 needs it, and dry-runs.
 *
 *   npm run external-agent -- keygen                 fresh secp256k1 key -> keys/external-agent.json (0600); prints only public data
 *   npm run external-agent -- status [--owner <acct>] the key's CIS-8 binding, read from chain (ownerOfKey)
 *   npm run external-agent -- plan-register [--owner <acct>] [--mandate <hash>] [--payer <acct>]
 *        builds registerExternalKey for the OWNER account: the EVM key signs CIS-8's canonical message
 *        (personal_sign), the owner would send the transaction. Dry-runs it with invokeInstance as the owner
 *        and prints exactly what the owner would sign. Writes out/testnet/external-agent-plan.json.
 *   npm run external-agent -- mandate
 *        the owner signs the external agent's mandate (MANDATE_FILE limits, agent = the key's CAIP-10 id,
 *        external = this key in the CIS-8 registry), offline, with OWNER_WALLET_FILE. Writes
 *        out/external-mandate.signed.json and prints the hash for plan-register --mandate. No transaction.
 *
 * Env: EXTERNAL_AGENT_KEY_FILE (default keys/external-agent.json), EXTERNAL_AGENT_NAMESPACE (default
 * eip155:84532, Base Sepolia), EXTERNAL_KEY_REGISTRY_CONTRACT (default 12801,0), OWNER_WALLET_FILE and
 * AGENT_WALLET_FILE (only `.value.address` is read from them, for the owner and the default payer).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AccountAddress, BlockHash, CcdAmount, ContractAddress, Energy, Parameter, ReceiveName, TransactionExpiry, TransactionHash } from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { explorerTx, grpcClient, loadConfig, loadWalletExport } from "../src/concordium/config.js";
import { cis8ErrorName, GrpcExternalKeyReader, parseContractRef } from "../src/concordium/cis8.js";
import { registryTool } from "../src/concordium/registry.js";
import {
  cis8CanonicalMessage,
  cis8Proof,
  externalAddress,
  externalAgentId,
  externalPublicKey,
  META_MANDATE,
  META_PAYER,
  PERSONAL_SIGN,
  registerExternalKeyParam,
  type ExternalKey,
} from "../src/core/external-agent.js";
import { personalDigest, randomPrivateKey, verifyPersonal } from "../src/core/secp256k1.js";
import { ConcordiumAccountProver } from "../src/concordium/account.js";
import { mandateHash, parseMandate, signMandate } from "../src/core/mandate.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const cfg = loadConfig();
const KEY_FILE = process.env.EXTERNAL_AGENT_KEY_FILE ?? "keys/external-agent.json";
const NAMESPACE = process.env.EXTERNAL_AGENT_NAMESPACE ?? "eip155:84532";
const OUT = "out/testnet";
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);

interface KeyFile {
  v: 1;
  namespace: string;
  keyType: ExternalKey["keyType"];
  publicKey: string;
  address: string;
  privateKey: string;
}

/** Reads only the account address of a Concordium wallet export (never its keys). */
function exportAddress(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  const a = (JSON.parse(readFileSync(path, "utf8")) as { value?: { address?: unknown } }).value?.address;
  return typeof a === "string" ? a : undefined;
}

function loadKey(): KeyFile {
  if (!existsSync(KEY_FILE)) throw new Error(`${KEY_FILE} not found: run \`npm run external-agent -- keygen\` first`);
  const k = JSON.parse(readFileSync(KEY_FILE, "utf8")) as KeyFile;
  if (externalPublicKey(k.privateKey, k.keyType) !== k.publicKey) throw new Error(`${KEY_FILE}: private key does not match its public key`);
  return k;
}
const keyOfFile = (k: KeyFile): ExternalKey => ({ namespace: k.namespace, keyType: k.keyType, publicKey: k.publicKey });

function owner(): string {
  const o = flag("owner") ?? exportAddress(process.env.OWNER_WALLET_FILE ?? "keys/owner.export");
  if (!o) throw new Error("owner account unknown: pass --owner <account> or set OWNER_WALLET_FILE");
  AccountAddress.fromBase58(o);
  return o;
}

async function main() {
  if (cmd === "mandate") {
    const k = loadKey();
    const key = keyOfFile(k);
    const ownerWallet = loadWalletExport(process.env.OWNER_WALLET_FILE ?? "keys/owner.export");
    const draft = JSON.parse(readFileSync(process.env.MANDATE_FILE ?? "mandate.example.json", "utf8")) as Record<string, unknown>;
    let spendFrom: { nonce: string; height: string } | undefined;
    const payer = exportAddress(process.env.AGENT_WALLET_FILE ?? "keys/agent.export");
    // Shared budget counter for the payer account, as for badge agents (SIGNET_SPEND_PROOF=1).
    if (process.env.SIGNET_SPEND_PROOF === "1" && payer) {
      const g = grpcClient(cfg);
      const n = await g.getNextAccountNonce(AccountAddress.fromBase58(payer));
      if (!n.allFinal) throw new Error("the payer account has transactions not yet final; try again in a few seconds");
      spendFrom = { nonce: n.nonce.value.toString(), height: (await g.getConsensusStatus()).lastFinalizedBlockHeight.toString() };
    }
    const { credential: _c, spendFrom: _s, ...rest } = draft;
    void _c;
    void _s;
    const mandate = parseMandate({
      ...rest,
      owner: ownerWallet.address,
      asset: process.env.SIGNET_ASSET || draft.asset,
      agent: externalAgentId(key),
      external: { registry: cfg.externalKeyRegistry, ...key },
      ...(spendFrom ? { spendFrom } : {}),
    });
    const signed = await signMandate(mandate, new ConcordiumAccountProver(ownerWallet));
    const out = process.env.EXTERNAL_MANDATE_FILE ?? "out/external-mandate.signed.json";
    mkdirSync("out", { recursive: true });
    writeFileSync(out, json(signed) + "\n");
    const hash = mandateHash(mandate);
    console.log(`external agent ${mandate.agent}`);
    console.log(`  owner        ${mandate.owner}`);
    console.log(`  key          ${key.namespace} ${key.keyType} ${key.publicKey}`);
    console.log(`  registry     CIS-8 <${cfg.externalKeyRegistry}>`);
    console.log(`  limits       ${mandate.perPaymentLimit} / ${mandate.dailyLimit} / ${mandate.hardLimit} ${mandate.asset}${spendFrom ? `, spend counted from nonce ${spendFrom.nonce}` : ""}`);
    console.log(`  mandate hash ${hash} -> ${out}`);
    console.log(`next: npm run external-agent -- plan-register --mandate ${hash}${payer ? ` --payer ${payer}` : ""}`);
    return;
  }

  if (cmd === "keygen") {
    if (existsSync(KEY_FILE)) throw new Error(`${KEY_FILE} exists; refusing to overwrite an agent key (move it away first)`);
    mkdirSync(KEY_FILE.replace(/\/[^/]*$/, "") || ".", { recursive: true });
    const privateKey = Buffer.from(randomPrivateKey()).toString("hex");
    const key: ExternalKey = { namespace: NAMESPACE, keyType: "secp256k1-compressed", publicKey: externalPublicKey(privateKey) };
    const file: KeyFile = { v: 1, ...key, address: externalAddress(key), privateKey };
    writeFileSync(KEY_FILE, JSON.stringify(file, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(`Wrote ${KEY_FILE} (mode 0600). The private key is not printed.`);
    console.log(`  address     ${file.address}`);
    console.log(`  agent id    ${externalAgentId(key)}`);
    console.log(`  CIS-8 key   ${key.namespace} / ${key.keyType} / ${key.publicKey}`);
    return;
  }

  const grpc = grpcClient(cfg);
  const reader = new GrpcExternalKeyReader(grpc, cfg.externalKeyRegistry, cfg.caip2);
  const k = loadKey();
  const key = keyOfFile(k);

  if (cmd === "status") {
    console.log(`Agent ${externalAgentId(key)} (CIS-8 <${cfg.externalKeyRegistry}> on ${cfg.network})`);
    const reg = await reader.ownerOfKey(key);
    if (!reg) {
      console.log("  not bound: no active CIS-8 registration for this key (run plan-register, then the owner sends it)");
      return;
    }
    const want = flag("owner") ?? exportAddress(process.env.OWNER_WALLET_FILE ?? "keys/owner.export");
    console.log(`  owner        ${reg.owner}${want ? (reg.owner === want ? "  (the owner: OK)" : `  (NOT the owner ${want})`) : ""}`);
    console.log(`  status       ${reg.status}, last updated ${new Date(reg.lastUpdated).toISOString()}`);
    console.log(`  proof scheme ${reg.proofScheme}`);
    for (const [mk, mv] of Object.entries(reg.metadata)) console.log(`  metadata     ${mk} = ${mv}`);
    return;
  }

  if (cmd === "plan-register") {
    const sender = owner();
    const contract = parseContractRef(cfg.externalKeyRegistry);
    const consensus = await grpc.getConsensusStatus();
    const genesis = BlockHash.toBuffer(consensus.genesisBlock);
    const genesisHex = Buffer.from(genesis).toString("hex");
    if (!cfg.caip2.endsWith(genesisHex.slice(0, 32))) throw new Error(`node genesis ${genesisHex} does not match ${cfg.caip2}`);
    const metadata: { key: string; value: string }[] = [];
    const mandate = flag("mandate");
    if (mandate) {
      if (!/^[0-9a-f]{64}$/.test(mandate)) throw new Error("--mandate must be the 64-hex mandate hash");
      metadata.push({ key: META_MANDATE, value: mandate });
    }
    const payer = flag("payer") ?? exportAddress(process.env.AGENT_WALLET_FILE ?? "keys/agent.export");
    if (payer) {
      AccountAddress.fromBase58(payer);
      metadata.push({ key: META_PAYER, value: payer });
    }

    // 1. The message CIS-8 checks, signed by the agent's EVM key (personal_sign; local, no transaction).
    const canonical = cis8CanonicalMessage({ account: AccountAddress.fromBase58(sender).decodedAddress, contract, genesisHash: genesis, key });
    const signature = cis8Proof(k.privateKey, canonical);
    if (!verifyPersonal(canonical, signature, Buffer.from(key.publicKey, "hex"))) throw new Error("self-check of the proof failed");
    const param = registerExternalKeyParam(key, signature, metadata);

    // 2. Cross-check with Concordium's own builder (hosted Agent Registry MCP), when reachable.
    const mcp = await registryTool(cfg.registryMcpUrl, "build_cis8_canonical_bytes", {
      network: cfg.network,
      concordium_account: sender,
      external_namespace: key.namespace,
      external_key_namespace: key.namespace,
      external_key_type: key.keyType,
      external_public_key_hex: key.publicKey,
      proof_scheme: PERSONAL_SIGN,
    });
    const mcpBytes = (mcp.data as { bytes_hex?: string } | undefined)?.bytes_hex;
    const mcpMatch = mcp.error ? `unavailable (${mcp.error.slice(0, 80)})` : mcpBytes === canonical.toString("hex") ? "identical" : `DIFFERENT: ${mcpBytes}`;
    const built = await registryTool(cfg.registryMcpUrl, "build_cis8_register", {
      network: cfg.network,
      sender,
      external_key: { namespace: key.namespace, key_type: key.keyType, public_key_hex: key.publicKey },
      proof: { scheme: PERSONAL_SIGN, signature_hex: signature.toString("hex") },
      metadata,
    });
    const builtHex = (built.data as { parameter_hex?: string } | undefined)?.parameter_hex;
    const paramMatch = built.error ? `unavailable (${built.error.slice(0, 80)})` : builtHex === param.toString("hex") ? "identical" : `DIFFERENT: ${builtHex}`;

    // 3. Dry-run as the owner (invokeInstance: free, nothing is sent).
    const name = await reader.contractName();
    const receiveName = `${name}.registerExternalKey`;
    const r = await grpc.invokeContract({
      invoker: AccountAddress.fromBase58(sender),
      contract: ContractAddress.create(contract.index, contract.subindex),
      method: ReceiveName.fromString(receiveName),
      parameter: Parameter.fromBuffer(param.buffer.slice(param.byteOffset, param.byteOffset + param.byteLength) as ArrayBuffer),
      energy: Energy.create(200_000n),
    });
    const used = r.usedEnergy.value;
    const why = r.tag === "failure" ? (r.reason as { tag?: string; rejectReason?: number } | null) : null;
    const reject = why?.tag === "RejectedReceive" ? Number(why.rejectReason) : undefined;
    const dryRun = r.tag === "success" ? { ok: true, usedEnergy: used, events: r.events.length } : { ok: false, usedEnergy: used, reason: reject !== undefined ? `${reject} ${cis8ErrorName(reject) ?? ""}`.trim() : json(r.reason).slice(0, 300) };
    const nonce = await grpc.getNextAccountNonce(AccountAddress.fromBase58(sender));

    const tx = {
      type: "Update (contract update), signed and sent by the owner",
      sender,
      nonce: nonce.nonce.value,
      amount: "0 CCD",
      contract: { index: contract.index, subindex: contract.subindex },
      receiveName,
      parameterHex: param.toString("hex"),
      maxContractExecutionEnergy: (used * 3n) / 2n + 1000n,
    };
    const plan = {
      network: cfg.network,
      cis8: cfg.externalKeyRegistry,
      genesisHash: genesisHex,
      agent: { id: externalAgentId(key), address: k.address, key },
      owner: sender,
      metadata,
      canonicalMessageHex: canonical.toString("hex"),
      personalSignDigestHex: Buffer.from(personalDigest(canonical)).toString("hex"),
      proof: { scheme: PERSONAL_SIGN, signatureHex: signature.toString("hex") },
      crossCheck: { canonicalVsHostedMcp: mcpMatch, parameterVsHostedMcp: paramMatch },
      parameterJson: { external_key: { namespace: key.namespace, key_type: key.keyType, public_key: key.publicKey }, proof: { scheme: PERSONAL_SIGN, signature: signature.toString("hex") }, metadata },
      dryRun,
      ownerWouldSign: tx,
      sent: false,
    };
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/external-agent-plan.json`, json(plan) + "\n");
    console.log(`CIS-8 registerExternalKey for ${externalAgentId(key)} -> owner ${sender} (${cfg.network}, <${cfg.externalKeyRegistry}>)`);
    console.log(`  canonical message (${canonical.length} bytes) vs hosted MCP builder: ${mcpMatch}`);
    console.log(`  parameter (${param.length} bytes) vs hosted MCP build_cis8_register: ${paramMatch}`);
    console.log(`  metadata: ${metadata.length ? metadata.map((m) => `${m.key}=${m.value}`).join(", ") : "(none)"}`);
    console.log(`  dry-run as the owner: ${dryRun.ok ? `ACCEPTED, ${used} energy` : `REJECTED: ${dryRun.reason}`}`);
    console.log("  The owner would sign and send (NOT sent):");
    console.log(json(tx).replace(/^/gm, "    "));
    console.log(`  Full plan: ${OUT}/external-agent-plan.json`);
    // --send: the owner signs and sends it (owner key file), only after the dry run accepted it.
    if (process.argv.includes("--send")) {
      if (!dryRun.ok) throw new Error("not sending: the dry run was rejected");
      const ownerFile = process.env.OWNER_WALLET_FILE;
      if (!ownerFile) throw new Error("not sending: set OWNER_WALLET_FILE (the owner signs CIS-8 registrations)");
      const ownerAcct = loadWalletExport(ownerFile);
      if (ownerAcct.address !== sender) throw new Error(`not sending: OWNER_WALLET_FILE is ${ownerAcct.address}, the plan's owner is ${sender}`);
      const signed = await Transaction.sign(
        Transaction.updateContract(
          { amount: CcdAmount.zero(), address: ContractAddress.create(contract.index, contract.subindex), receiveName: ReceiveName.fromString(receiveName), message: Parameter.fromBuffer(param.buffer.slice(param.byteOffset, param.byteOffset + param.byteLength) as ArrayBuffer) },
          Energy.create(tx.maxContractExecutionEnergy),
        )
          .addMetadata({ sender: ownerAcct.accountAddress, nonce: nonce.nonce, expiry: TransactionExpiry.futureMinutes(5) })
          .build(),
        ownerAcct.signer,
      );
      const hash = await grpc.sendTransaction(Transaction.finalize(signed));
      await grpc.waitForTransactionFinalization(hash, 90_000);
      console.log(`  SENT: ${explorerTx(cfg, TransactionHash.toHexString(hash))}`);
      const after = await reader.ownerOfKey(key);
      console.log(`  CIS-8 now: ${after ? `bound to ${after.owner}` : "not bound (check the explorer)"}`);
    }
    return;
  }

  console.error("usage: npm run external-agent -- keygen | status [--owner <acct>] | mandate | plan-register [--owner <acct>] [--mandate <hash>] [--payer <acct>]");
  process.exit(2);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
