/**
 * npm run ccd-signer:check — the agent's key in Concordium's ccd-signer, checked end to end without sending
 * anything: one badge-proof message and one EUDemo-style payment are shown to the signer, signed there, and
 * checked against the agent account's keys on chain. Needs AGENT_ACCOUNT (and CCD_SIGNER_* as for live runs);
 * see docs/ccd-signer.md. The payment names a sponsor and carries no sponsor signature, so it cannot be submitted.
 */
import "dotenv/config";
import { AccountAddress, TransactionExpiry, verifyMessageSignature } from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { ConcordiumAccountProver } from "../src/concordium/account.js";
import { CcdSignerCli, CcdSignerMcp, ccdSignerAccount } from "../src/concordium/ccd-signer.js";
import { grpcClient, loadConfig } from "../src/concordium/config.js";
import { pltTransferWithMemo } from "../src/concordium/rail.js";
import { reviewed } from "../src/concordium/reviewed-signer.js";

const address = process.env.AGENT_ACCOUNT;
if (!address) throw new Error("set AGENT_ACCOUNT to the agent's account address (see docs/ccd-signer.md)");
const cfg = loadConfig();
const grpc = grpcClient(cfg);
const key = process.env.CCD_SIGNER_KEY;
const transport =
  process.env.CCD_SIGNER_TRANSPORT === "cli"
    ? new CcdSignerCli({ network: cfg.network, bin: process.env.CCD_SIGNER_BIN, key })
    : new CcdSignerMcp({ network: cfg.network, bin: process.env.CCD_SIGNER_MCP_BIN, key, onReady: (s) => console.log(`ccd-signer: ${s.replace(/\s+/g, " ").slice(0, 300)}`) });
const acc = ccdSignerAccount(address, grpc, transport);
const info = () => grpc.getAccountInfo(acc.accountAddress);

let failed = false;
let waited = false;
const step = async (name: string, f: () => Promise<string>) => {
  // A new signer instance with encrypted keys starts locked: wait (up to 3 minutes) for a person to unlock it.
  for (const until = Date.now() + 180_000; ; ) {
    try {
      return console.log(`ok   ${name}: ${await f()}`);
    } catch (e) {
      const msg = (e as Error).message;
      if (/(?<!un)locked/i.test(msg) && Date.now() < until) {
        if (!waited) console.log("The signer is locked. From another terminal: ccd-config-manager service signer instances, then ... unlock --instance <id>");
        waited = true;
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      failed = true;
      return console.log(`FAIL ${name}: ${msg}`);
    }
  }
};

await step("badge proof (account message)", async () => {
  const message = `signet ccd-signer check ${new Date().toISOString()}`;
  const sig = await new ConcordiumAccountProver(acc).sign(message);
  if (!(await verifyMessageSignature(message, sig, await info()))) throw new Error("signature does not verify against the account on chain");
  return "signed in ccd-signer, verifies against the account's keys on chain";
});

await step("payment (sponsored token transfer, not submitted)", async () => {
  const asset = process.env.SIGNET_ASSET ?? "EUDemo";
  const { nonce } = await grpc.getNextAccountNonce(acc.accountAddress);
  const built = pltTransferWithMemo(address, "1", asset, 6, "signet:ccd-signer-check")
    .addMetadata({ sender: acc.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(2) })
    .addSponsor(AccountAddress.fromBase58(address))
    .build();
  reviewed(acc.signer)!.reviewTransaction(built);
  await Transaction.sign(built, acc.signer); // the reviewed signer checks the signature against the chain
  return `1 base unit of ${asset} to self, signed in ccd-signer and checked against the account's keys; nothing sent`;
});

console.log(failed ? "\nThe agent cannot sign through ccd-signer yet (see the reasons above)." : "\nThe agent's key in ccd-signer works for payments and badge proofs.");
process.exit(failed ? 1 : 0);
