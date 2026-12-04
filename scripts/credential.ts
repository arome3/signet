/**
 * The mandate as a revocable CIS-4 credential (Concordium Web3 ID) and the owner's kill switch.
 *
 *   npm run credential -- init              owner creates a CIS-4 registry from Concordium's template module
 *                                           (no Rust needed); writes out/testnet/credential.json
 *   npm run credential -- holder            creates the agent's holder key (keys/agent-holder.json) and prints its public key
 *   (then add CREDENTIAL_REGISTRY to .env and run `npm run mandate:sign` + `npm run testnet -- publish-mandate`)
 *   npm run credential -- register          registers the signed mandate's credential (owner signs)
 *   npm run credential -- update-metadata   after re-signing the mandate (same holder key): points the credential's
 *                                           metadata hash at the new mandate (template's updateCredentialMetadata)
 *   npm run credential -- status            Active / Revoked / Expired / NotActivated, read from chain
 *   npm run credential -- revoke [reason]   the Stop button: every merchant refuses the agent from the next block
 *   npm run credential -- restore           undo a Stop (the template's restoreCredential)
 *
 * Every update is dry-run first and not sent if the contract would reject it. Prints addresses, public
 * keys and transaction links only, never secret keys.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  AccountAddress,
  CcdAmount,
  CIS4Contract,
  ContractName,
  Energy,
  EntrypointName,
  ModuleReference,
  ReceiveName,
  serializeUpdateContractParameters,
  SequenceNumber,
  serializeInitContractParameters,
  Timestamp,
  TransactionExpiry,
  TransactionHash,
  type ConcordiumGRPCClient,
} from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { contractAddress } from "../src/concordium/credential.js";
import { explorerTx, grpcClient, loadConfig, loadWalletExport, type LoadedAccount } from "../src/concordium/config.js";
import { CIS4_TEMPLATE_MODULE, CREDENTIAL_TYPE, credentialMetadataHash, generateHolderKey, type HolderKey } from "../src/core/credential.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";
import { ConcordiumStopSwitch } from "../src/concordium/stop.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));
const cfg = loadConfig();
const grpc = grpcClient(cfg);
const CONTRACT = ContractName.fromString("credential_registry");
const STATE = "out/testnet/credential.json";
const HOLDER_FILE = process.env.AGENT_HOLDER_KEY_FILE ?? "keys/agent-holder.json";
const ISSUER_FILE = process.env.CREDENTIAL_ISSUER_KEY_FILE ?? "keys/credential-issuer.json";
const BASE = process.env.CREDENTIAL_BASE_URL ?? "https://signet.arnen.ai/credentials";

function loadOrCreateKey(path: string): HolderKey {
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as HolderKey;
  const k = generateHolderKey();
  mkdirSync("keys", { recursive: true });
  writeFileSync(path, JSON.stringify(k, null, 2) + "\n", { mode: 0o600 });
  return k;
}

function registryAddress(): string {
  const r = process.env.CREDENTIAL_REGISTRY ?? (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as { registry: string }).registry : undefined);
  if (!r) {
    console.error("no registry: run `npm run credential -- init` (or set CREDENTIAL_REGISTRY)");
    process.exit(1);
  }
  return r;
}

type Meta = { sender: AccountAddress.Type; nonce: SequenceNumber.Type; expiry: TransactionExpiry.Type };
async function send(owner: LoadedAccount, build: (meta: Meta) => ReturnType<typeof Transaction.sign>) {
  const { nonce } = await grpc.getNextAccountNonce(owner.accountAddress);
  const signed = await build({ sender: owner.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) });
  const hash = await grpc.sendTransaction(Transaction.finalize(signed));
  const outcome = await grpc.waitForTransactionFinalization(hash, 90_000);
  const hex = TransactionHash.toHexString(hash);
  console.log(`  tx ${explorerTx(cfg, hex)}`);
  return outcome;
}

async function schema(g: ConcordiumGRPCClient): Promise<ArrayBuffer> {
  const s = await g.getEmbeddedSchema(ModuleReference.fromHexString(CIS4_TEMPLATE_MODULE));
  if (!s) throw new Error("template module has no embedded schema");
  return s.buffer;
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case "init": {
    const owner = loadWalletExport(need("OWNER_WALLET_FILE"));
    const issuer = loadOrCreateKey(ISSUER_FILE);
    const params = {
      issuer_metadata: { url: `${BASE}/issuer.json`, hash: { None: [] } },
      credential_type: { credential_type: CREDENTIAL_TYPE },
      schema: { schema_ref: { url: `${BASE}/schema.json`, hash: { None: [] } } },
      issuer_account: { None: [] },
      issuer_key: issuer.publicKey,
      revocation_keys: [],
    };
    const param = serializeInitContractParameters(CONTRACT, params, await schema(grpc));
    console.log(`creating a ${CREDENTIAL_TYPE} registry owned by ${owner.address} (module ${CIS4_TEMPLATE_MODULE.slice(0, 12)}...)`);
    const outcome = await send(owner, (meta) =>
      Transaction.sign(
        Transaction.initContract({ amount: CcdAmount.zero(), moduleRef: ModuleReference.fromHexString(CIS4_TEMPLATE_MODULE), initName: CONTRACT, param }, Energy.create(30_000))
          .addMetadata(meta)
          .build(),
        owner.signer,
      ),
    );
    const s = outcome.summary as { type?: string; contractInitialized?: { address: { index: bigint; subindex: bigint } }; rejectReason?: unknown };
    if (!s.contractInitialized) {
      console.error(`init rejected: ${JSON.stringify(s.rejectReason ?? s, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      process.exit(1);
    }
    const registry = `${s.contractInitialized.address.index},${s.contractInitialized.address.subindex}`;
    mkdirSync("out/testnet", { recursive: true });
    writeFileSync(STATE, JSON.stringify({ registry, owner: owner.address, module: CIS4_TEMPLATE_MODULE, issuerKey: issuer.publicKey }, null, 2) + "\n");
    console.log(`registry <${registry}> -> ${STATE}\nadd CREDENTIAL_REGISTRY=${registry} to .env`);
    break;
  }
  case "holder": {
    const k = loadOrCreateKey(HOLDER_FILE);
    console.log(`agent holder key (public): ${k.publicKey}\nsecret kept in ${HOLDER_FILE}; next: CREDENTIAL_REGISTRY in .env, then npm run mandate:sign`);
    break;
  }
  case "register": {
    const owner = loadWalletExport(need("OWNER_WALLET_FILE"));
    const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
    if (!mandate.credential) {
      console.error("the signed mandate names no credential: set CREDENTIAL_REGISTRY and re-run npm run mandate:sign");
      process.exit(1);
    }
    if (mandate.owner !== owner.address) {
      console.error(`OWNER_WALLET_FILE is ${owner.address} but the mandate's owner is ${mandate.owner}`);
      process.exit(1);
    }
    const contract = await CIS4Contract.create(grpc, contractAddress(mandate.credential.registry));
    const info = {
      holderPubKey: mandate.credential.holderKey,
      holderRevocable: true,
      validFrom: Timestamp.fromDate(mandate.validFrom ? new Date(mandate.validFrom) : new Date()),
      validUntil: Timestamp.fromDate(new Date(mandate.validUntil)),
      metadataUrl: { url: `${BASE}/${mandate.credential.holderKey}.json`, hash: credentialMetadataHash(mandate) },
    };
    const dry = await contract.dryRun.registerCredential(owner.accountAddress, info);
    if (dry.tag !== "success") {
      console.error(`registerCredential would be rejected: ${JSON.stringify(dry, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      process.exit(1);
    }
    console.log(`registering credential ${mandate.credential.holderKey.slice(0, 16)}... in <${mandate.credential.registry}> (metadata hash ${info.metadataUrl.hash.slice(0, 16)}...)`);
    const hash = await contract.registerCredential(owner.signer, { senderAddress: owner.accountAddress, energy: Energy.create(10_000) }, info);
    await grpc.waitForTransactionFinalization(hash, 90_000);
    console.log(`  tx ${explorerTx(cfg, TransactionHash.toHexString(hash))}`);
    break;
  }
  case "update-metadata": {
    // Same holder key, new mandate (e.g. a new asset): the credential must name the new mandate's hash, or
    // merchants refuse it (credential_mandate_mismatch). Dry-run as the owner; nothing is sent if rejected.
    const owner = loadWalletExport(need("OWNER_WALLET_FILE"));
    const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
    if (!mandate.credential) throw new Error("the signed mandate names no credential");
    if (mandate.owner !== owner.address) throw new Error(`OWNER_WALLET_FILE is ${owner.address} but the mandate's owner is ${mandate.owner}`);
    const address = contractAddress(mandate.credential.registry);
    const schema = await grpc.getEmbeddedSchema(ModuleReference.fromHexString(CIS4_TEMPLATE_MODULE));
    if (!schema) throw new Error("template module has no embedded schema");
    const contract = ContractName.fromString("credential_registry");
    const entry = EntrypointName.fromString("updateCredentialMetadata");
    const hashHex = credentialMetadataHash(mandate);
    const parameters = [{ credential_id: mandate.credential.holderKey, metadata_url: { url: `${BASE}/${mandate.credential.holderKey}.json`, hash: { Some: [hashHex] } } }];
    const message = serializeUpdateContractParameters(contract, entry, parameters, schema.buffer);
    const receiveName = ReceiveName.create(contract, entry);
    const dry = await grpc.invokeContract({ contract: address, invoker: owner.accountAddress, method: receiveName, parameter: message, energy: Energy.create(10_000) });
    if (dry.tag !== "success") throw new Error(`updateCredentialMetadata would be rejected, nothing sent: ${JSON.stringify(dry, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 300)}`);
    console.log(`updating credential ${mandate.credential.holderKey.slice(0, 16)}... metadata hash -> ${hashHex.slice(0, 16)}... (dry run accepted)`);
    const { nonce } = await grpc.getNextAccountNonce(owner.accountAddress);
    const signed = await Transaction.sign(
      Transaction.updateContract({ amount: CcdAmount.zero(), address, receiveName, message }, Energy.create(10_000))
        .addMetadata({ sender: owner.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) })
        .build(),
      owner.signer,
    );
    const hash = await grpc.sendTransaction(Transaction.finalize(signed));
    await grpc.waitForTransactionFinalization(hash, 90_000);
    const entryNow = await (await CIS4Contract.create(grpc, address)).credentialEntry(mandate.credential.holderKey);
    const now = (entryNow as { credentialInfo?: { metadataUrl?: { hash?: string } } }).credentialInfo?.metadataUrl?.hash;
    console.log(`  tx ${explorerTx(cfg, TransactionHash.toHexString(hash))}${now ? `; metadata hash now ${now === hashHex ? "matches the mandate" : now}` : ""}`);
    break;
  }
  case "status":
  case "revoke":
  case "restore": {
    const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
    const ref = mandate.credential ?? { registry: registryAddress(), holderKey: loadOrCreateKey(HOLDER_FILE).publicKey };
    const contract = await CIS4Contract.create(grpc, contractAddress(ref.registry));
    const before = await contract.credentialStatus(ref.holderKey);
    console.log(`credential ${ref.holderKey.slice(0, 16)}... in <${ref.registry}>: ${["Active", "Revoked", "Expired", "NotActivated"][before] ?? before}`);
    if (cmd === "status") break;
    const owner = loadWalletExport(need("OWNER_WALLET_FILE"));
    const reason = rest.join(" ") || (cmd === "revoke" ? "owner pressed Stop" : "owner restored");
    const sw = new ConcordiumStopSwitch(grpc, owner.address, ref, owner.signer);
    try {
      const tx = cmd === "revoke" ? await sw.stop(reason) : await sw.resume(reason);
      console.log(`  ${cmd === "revoke" ? "STOP" : "RESUME"} sent: ${explorerTx(cfg, tx)}`);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
    const after = await contract.credentialStatus(ref.holderKey);
    console.log(`now: ${["Active", "Revoked", "Expired", "NotActivated"][after] ?? after}`);
    break;
  }
  default:
    console.error("usage: npm run credential -- init | holder | register | status | revoke [reason] | restore");
    process.exit(1);
}
