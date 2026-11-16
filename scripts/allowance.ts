/**
 * Allowance account: the agent's balance is the chain's hard cap on its spending (testnet, before locks).
 *
 *   npm run allowance -- status            agent balance vs. the mandate's daily limit
 *   npm run allowance -- top-up [amount]   owner sends the agent enough to reach the daily limit (or `amount`,
 *                                          atomic units, never above the daily limit), memo signet-allowance:<mandate hash>
 *
 * Reads .env (SIGNED_MANDATE_FILE, AGENT_BADGE, AGENT_WALLET_FILE, OWNER_WALLET_FILE, SIGNET_ASSET).
 * Prints addresses, amounts and transaction links only, never key material.
 */
import { existsSync } from "node:fs";
import { AccountAddress, CcdAmount, DataBlob, TransactionExpiry, TransactionHash } from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { formatAmount, loadAsset, transferIssue } from "../src/concordium/asset.js";
import { explorerTx, grpcClient, loadConfig, loadWalletExport } from "../src/concordium/config.js";
import { pltTransferWithMemo } from "../src/concordium/rail.js";
import { planAllowance } from "../src/core/allowance.js";
import { loadSignedMandate } from "../src/core/mandate-file.js";
import { encodeMemo } from "../src/core/memo.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const need = (n: string) => process.env[n] || (console.error(`missing env ${n} (see .env.example)`), process.exit(1));

const [cmd = "status", amountArg] = process.argv.slice(2);
if (cmd !== "status" && cmd !== "top-up") {
  console.error("usage: npm run allowance -- status | top-up [amount]");
  process.exit(1);
}

const cfg = loadConfig();
const grpc = grpcClient(cfg);
const { mandate } = loadSignedMandate(process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json", need("AGENT_BADGE"));
const agent = loadWalletExport(need("AGENT_WALLET_FILE")).address;
const asset = await loadAsset(grpc, mandate.asset);

async function balanceOf(address: string): Promise<bigint> {
  const info = await grpc.getAccountInfo(AccountAddress.fromBase58(address));
  if (asset.kind === "ccd") return info.accountAvailableBalance.microCcdAmount;
  const t = info.accountTokens.find((x) => x.id.toString() === asset.symbol);
  return t ? BigInt(t.state.balance.value.toString()) : 0n;
}

const balance = await balanceOf(agent);
const plan = planAllowance(mandate, balance, amountArg ? { target: BigInt(amountArg) } : {});
const fmt = (a: bigint) => formatAmount(a, asset.decimals, asset.symbol);
console.log(`agent ${agent}`);
console.log(`balance ${fmt(balance)}; daily limit ${fmt(BigInt(mandate.dailyLimit))}; target ${fmt(plan.target)}`);

if (cmd === "status" || plan.topUp === 0n) {
  console.log(plan.topUp === 0n ? `no top-up needed (${plan.reason})` : `top-up needed: ${fmt(plan.topUp)}`);
  process.exit(0);
}

const owner = loadWalletExport(need("OWNER_WALLET_FILE"));
if (owner.address !== mandate.owner) {
  console.error(`OWNER_WALLET_FILE is ${owner.address} but the mandate's owner is ${mandate.owner}`);
  process.exit(1);
}
const issue = await transferIssue(grpc, asset.symbol, owner.address, agent, plan.topUp);
if (issue) {
  console.error(`refused before sending: ${issue}`);
  process.exit(1);
}
const { nonce } = await grpc.getNextAccountNonce(owner.accountAddress);
const meta = { sender: owner.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) };
const signed =
  asset.kind === "ccd"
    ? await Transaction.sign(
        Transaction.transfer({ toAddress: AccountAddress.fromBase58(agent), amount: CcdAmount.fromMicroCcd(plan.topUp) }, new DataBlob(new Uint8Array(encodeMemo(plan.memo)).buffer as ArrayBuffer))
          .addMetadata(meta)
          .build(),
        owner.signer,
      )
    : await Transaction.sign(pltTransferWithMemo(agent, plan.topUp.toString(), asset.symbol, asset.decimals, plan.memo).addMetadata(meta).build(), owner.signer);
const hash = await grpc.sendTransaction(Transaction.finalize(signed));
await grpc.waitForTransactionFinalization(hash, 60_000);
const hex = TransactionHash.toHexString(hash);
console.log(`topped up ${fmt(plan.topUp)} -> ${explorerTx(cfg, hex)}`);
