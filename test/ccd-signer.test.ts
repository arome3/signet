import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AccountAddress,
  AccountTransactionV0,
  AccountTransactionV1,
  buildBasicAccountSigner,
  CcdAmount,
  SequenceNumber,
  TransactionExpiry,
  TransactionHash,
  verifyMessageSignature,
  type AccountTransactionSignature,
} from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { ConcordiumAccountProver } from "../src/concordium/account.js";
import { ConcordiumAnchorSink } from "../src/concordium/anchor.js";
import { ConcordiumProofRequester } from "../src/concordium/proofs.js";
import { CcdSignerCli, CcdSignerMcp, ccdSignerAccount, parseSignerStatus, signerEnv } from "../src/concordium/ccd-signer.js";
import { unlockAgentKey } from "../src/live.js";
import { loadConfig } from "../src/concordium/config.js";
import { ccdTransferWithMemo } from "../src/concordium/rail.js";
import { messageDigest, reviewBuilds, ReviewedAccountSigner, type ReviewingSigner } from "../src/concordium/reviewed-signer.js";

/**
 * The agent's key in Concordium's ccd-signer (CCD Agent Kit): Signet shows it whole transactions and messages,
 * refuses to sign anything else, and verifies what comes back. The fake signer below does what the real one
 * does with Signet's hex: decode it into a transaction and sign that.
 */
const ADDRESS = "4UYEuowPxPRBVzuHsECy4UwMxprgyTQd74B7HRuFsCYPohJEM3";
const account = AccountAddress.fromBase58(ADDRESS);
const keypair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    priv: privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("hex"),
    pub: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
  };
};
const key = keypair();
const accountInfo = async () =>
  ({ accountAddress: account, accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: "Ed25519", verifyKey: key.pub } } } } } } } }) as never;

class FakeCcdSigner implements ReviewingSigner {
  seen: { version: number; payload: unknown }[] = [];
  messages: string[] = [];
  constructor(private readonly priv = key.priv) {}
  async signTransaction(hex: string): Promise<AccountTransactionSignature> {
    const bytes = Buffer.from(hex, "hex");
    const NS = bytes[0] === 3 ? AccountTransactionV1 : AccountTransactionV0;
    const body = bytes.subarray(1);
    const t = (NS as typeof AccountTransactionV1).deserialize(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) as never;
    this.seen.push({ version: bytes[0] === 3 ? 1 : 0, payload: (t as { payload: unknown }).payload });
    return buildBasicAccountSigner(this.priv).sign(ab((NS as typeof AccountTransactionV1).signDigest(t)));
  }
  async signMessage(acc: string, messageHex: string) {
    this.messages.push(Buffer.from(messageHex, "hex").toString("utf8"));
    return buildBasicAccountSigner(this.priv).sign(ab(messageDigest(acc, Buffer.from(messageHex, "hex"))));
  }
}
const ab = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const meta = { sender: account, nonce: SequenceNumber.create(7n), expiry: TransactionExpiry.fromEpochSeconds(2_000_000_000) };

describe("the agent's key in ccd-signer", () => {
  it("a payment the x402 client builds is shown to the signer whole, and the signature verifies", async () => {
    const fake = new FakeCcdSigner();
    const signer = new ReviewedAccountSigner(ADDRESS, fake, accountInfo);
    // The x402 client's builder slot, as Signet's memo swap leaves it.
    const client = { buildCcdTransfer: (to: string, amount: string) => ccdTransferWithMemo(to, amount, "signet:ab") };
    reviewBuilds(client, ["buildCcdTransfer"], signer);
    const built = client.buildCcdTransfer(ADDRESS, "4300000").addMetadata(meta).addSponsor(account).build();
    const signed = await Transaction.sign(built, signer);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].version).toBe(1);
    expect(JSON.stringify(fake.seen[0].payload, (_, v) => (typeof v === "bigint" ? v.toString() : v))).toContain("4300000");
    expect(Object.keys((signed as unknown as { signatures: { sender: object } }).signatures.sender)).toEqual(["0"]);
  });

  it("badge proofs: the signer is shown the message, and the account-message signature verifies", async () => {
    const fake = new FakeCcdSigner();
    const prover = new ConcordiumAccountProver({ address: ADDRESS, accountAddress: account, signer: new ReviewedAccountSigner(ADDRESS, fake, accountInfo), privateKeyHex: "" });
    const sig = await prover.sign("signet challenge 42");
    expect(fake.messages).toEqual(["signet challenge 42"]);
    expect(await verifyMessageSignature("signet challenge 42", sig, await accountInfo())).toBe(true);
  });

  it("anchors: the RegisterData transaction is reviewed, signed and sent", async () => {
    const fake = new FakeCcdSigner();
    let sent: unknown;
    const grpc = {
      getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(3n) }),
      sendTransaction: async (t: unknown) => ((sent = t), TransactionHash.fromHexString("aa".repeat(32))),
      waitForTransactionFinalization: async () => ({}),
    };
    const sink = new ConcordiumAnchorSink(loadConfig({ SIGNET_NETWORK: "testnet" }), grpc as never, { address: ADDRESS, accountAddress: account, signer: new ReviewedAccountSigner(ADDRESS, fake, accountInfo), privateKeyHex: "" });
    const r = await sink.register(new Uint8Array([1, 2, 3]));
    expect(r.txHash).toBe("aa".repeat(32));
    expect(fake.seen).toEqual([expect.objectContaining({ version: 0 })]);
    expect(sent).toBeDefined();
  });

  it("approval requests: the agent's CCDVRA anchor is shown to the signer, and the request names that transaction", async () => {
    // Hosted, the owner's key is not on the server, so the agent anchors the owner's approval request.
    const fake = new FakeCcdSigner();
    let sent: unknown;
    const grpc = {
      getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(5n) }),
      sendTransaction: async (t: unknown) => ((sent = t), TransactionHash.fromHexString("bb".repeat(32))),
    };
    const requester = new ConcordiumProofRequester(loadConfig({ SIGNET_NETWORK: "testnet" }), grpc as never, { address: ADDRESS, accountAddress: account, signer: new ReviewedAccountSigner(ADDRESS, fake, accountInfo), privateKeyHex: "" });
    const req = (await requester.create({ resourceId: "signet:order:ab", contextString: "signet-approval:test", issuers: [0, 4], statements: [{ type: "valid_id" }], info: { app: "signet", kind: "approval" } })) as { transactionRef: string };
    expect(fake.seen).toEqual([expect.objectContaining({ version: 0 })]);
    expect(JSON.stringify(fake.seen[0].payload)).toMatch(/data/i);
    expect(sent).toBeDefined();
    expect(req.transactionRef).toBe("bb".repeat(32));
  });

  it("refuses to sign what it was not shown, or a different transaction", async () => {
    const signer = new ReviewedAccountSigner(ADDRESS, new FakeCcdSigner(), accountInfo);
    const a = Transaction.transfer({ toAddress: account, amount: CcdAmount.fromMicroCcd(1n) }).addMetadata(meta).build();
    const b = Transaction.transfer({ toAddress: account, amount: CcdAmount.fromMicroCcd(999n) }).addMetadata(meta).build();
    await expect(Transaction.sign(a, signer)).rejects.toThrow("ccd_signer_nothing_under_review");
    signer.reviewTransaction(a);
    await expect(Transaction.sign(b, signer)).rejects.toThrow("ccd_signer_digest_not_reviewed");
    // A review is used once.
    signer.reviewTransaction(a);
    await Transaction.sign(a, signer);
    await expect(Transaction.sign(a, signer)).rejects.toThrow("ccd_signer_nothing_under_review");
  });

  it("refuses a signature that is not by the account's on-chain key", async () => {
    const signer = new ReviewedAccountSigner(ADDRESS, new FakeCcdSigner(keypair().priv), accountInfo);
    const a = Transaction.transfer({ toAddress: account, amount: CcdAmount.fromMicroCcd(1n) }).addMetadata(meta).build();
    signer.reviewTransaction(a);
    await expect(Transaction.sign(a, signer)).rejects.toThrow("ccd_signer_signature_invalid");
  });
});

describe("the ccd-signer CLI adapter", () => {
  const hex = "00".repeat(4);
  const capture = (out: object) => {
    const calls: { args: string[]; file: string }[] = [];
    return {
      calls,
      run: async (args: string[]) => {
        calls.push({ args, file: readFileSync(args[args.indexOf("--input-file") + 1], "utf8") });
        return JSON.stringify(out);
      },
    };
  };

  it("signs as sender on the configured network, passing the artifact by file", async () => {
    const c = capture({ roleSigned: "sender", newSignature: { 0: { 0: "ab" } } });
    const cli = new CcdSignerCli({ network: "testnet", key: "0:0", run: c.run });
    expect(await cli.signTransaction(hex)).toEqual({ 0: { 0: "ab" } });
    expect(c.calls[0].args).toEqual(["--network", "testnet", "sign", "--input-file", expect.any(String), "--role", "sender", "--key", "0:0"]);
    expect(c.calls[0].file).toBe(hex);
  });

  it("refuses output that is not a sender signature, or a message it did not ask for", async () => {
    await expect(new CcdSignerCli({ network: "testnet", run: capture({ roleSigned: "sponsor", newSignature: { 0: { 0: "ab" } } }).run }).signTransaction(hex)).rejects.toThrow("ccd_signer_no_sender_signature");
    const other = capture({ account: ADDRESS, messageHex: "ff", signature: { 0: { 0: "ab" } } });
    await expect(new CcdSignerCli({ network: "testnet", run: other.run }).signMessage(ADDRESS, "00")).rejects.toThrow("ccd_signer_message_mismatch");
  });

  it("runs the signer on the Node it was installed with when given an absolute bin path", () => {
    const env = signerEnv("/home/u/.nvm/versions/node/v24.19.0/bin/ccd-signer-mcp", { PATH: "/usr/bin", HOME: "/home/u" });
    expect(env.PATH.split(":")[0]).toBe("/home/u/.nvm/versions/node/v24.19.0/bin");
    expect(env.HOME).toBe("/home/u");
    expect(signerEnv("ccd-signer-mcp", { PATH: "/usr/bin" }).PATH).toBe("/usr/bin");
  });

  it("an account from ccd-signer carries no private key", () => {
    const acc = ccdSignerAccount(ADDRESS, {} as never, new FakeCcdSigner());
    expect(acc.privateKeyHex).toBe("");
    expect(acc.signer).toBeInstanceOf(ReviewedAccountSigner);
  });
});

describe("the ccd-signer MCP adapter (one running signer, unlocked once by a person)", () => {
  it("calls sign_transaction as sender on the network, without finalizing", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const mcp = new CcdSignerMcp({ network: "testnet", key: "0:0", callTool: async (name, args) => (calls.push({ name, args }), { structuredContent: { roleSigned: "sender", newSignature: { 0: { 0: "ab" } } } }) });
    expect(await mcp.signTransaction("0300")).toEqual({ 0: { 0: "ab" } });
    expect(calls).toEqual([{ name: "sign_transaction", args: { network: "testnet", transactionHex: "0300", role: "sender", keys: ["0:0"], finalize: false } }]);
  });
  it("waits while the signer is locked, then signs once a person unlocks it", async () => {
    let n = 0;
    const told: string[] = [];
    const mcp = new CcdSignerMcp({
      network: "testnet",
      unlockWaitMs: 1000,
      pollMs: 1,
      onLocked: (c) => told.push(c),
      callTool: async () => (++n < 3 ? { isError: true, content: [{ text: "Signing failed: ENCRYPTED_STORAGE_LOCKED" }] } : { structuredContent: { roleSigned: "sender", newSignature: { 0: { 0: "ab" } } } }),
    });
    expect(await mcp.signTransaction("0300")).toEqual({ 0: { 0: "ab" } });
    expect(n).toBe(3);
    expect(told).toHaveLength(1);
  });
  it("passes on the signer's refusal (for example: still locked) and refuses a message it did not ask for", async () => {
    const locked = new CcdSignerMcp({ network: "testnet", callTool: async () => ({ isError: true, content: [{ text: "software signer is locked" }] }) });
    await expect(locked.signTransaction("0300")).rejects.toThrow("ccd-signer refused: software signer is locked");
    const other = new CcdSignerMcp({ network: "testnet", callTool: async () => ({ structuredContent: { account: ADDRESS, messageHex: "ff", signature: { 0: { 0: "ab" } } } }) });
    await expect(other.signMessage(ADDRESS, "00")).rejects.toThrow("ccd_signer_message_mismatch");
  });
});

describe("unlocking the signer before a run", () => {
  const status = (state: string) => JSON.stringify({ instanceId: "ab12", status: state, unlockCommand: "ccd-config-manager service signer unlock --instance ab12" });
  const signer = (states: string[], runs: string[][] = []) => {
    let i = 0;
    return new CcdSignerMcp({
      network: "testnet",
      pollMs: 1,
      callTool: async () => ({}),
      readStatus: async () => status(states[Math.min(i++, states.length - 1)]),
      runConfigManager: async (args) => (runs.push(args), 0),
    });
  };

  it("reads the signer's instance status", () => {
    expect(parseSignerStatus(status("locked"))).toEqual({ holder: "ccd-signer", state: "locked", instance: "ab12", unlockCommand: "ccd-config-manager service signer unlock --instance ab12" });
    expect(parseSignerStatus("not json").state).toBe("unknown");
  });

  it("at a terminal, runs the signer's own unlock prompt for this instance", async () => {
    const runs: string[][] = [];
    // connect, status, then unlocked after the prompt
    const s = await signer(["locked", "locked", "unlocked"], runs).prepare({ interactive: true, waitMs: 0 });
    expect(s.state).toBe("unlocked");
    expect(runs).toEqual([["service", "signer", "unlock", "--instance", "ab12"]]);
  });

  it("says so after each prompt that leaves the key locked (the kit words a wrong password as invalid-json)", async () => {
    const runs: string[][] = [];
    let stillLocked = 0;
    // connect, status, then locked after the first try and unlocked after the second
    const s = await signer(["locked", "locked", "locked", "unlocked"], runs).prepare({ interactive: true, waitMs: 0, onStillLocked: () => stillLocked++ });
    expect(s.state).toBe("unlocked");
    expect(runs).toHaveLength(2);
    expect(stillLocked).toBe(1);
  });

  it("without a terminal, reports the unlock command and waits until a person unlocks it", async () => {
    const told: string[] = [];
    const runs: string[][] = [];
    const s = await signer(["locked", "locked", "locked", "unlocked"], runs).prepare({ interactive: false, waitMs: 1000, onWaiting: (c) => told.push(c) });
    expect(s.state).toBe("unlocked");
    expect(runs).toEqual([]);
    expect(told).toEqual(["ccd-config-manager service signer unlock --instance ab12"]);
  });

  it("refuses to start a run while the key stays locked (fail closed)", async () => {
    const logs: string[] = [];
    process.env.CCD_SIGNER_UNLOCK_WAIT_SECONDS = "0";
    try {
      await expect(unlockAgentKey(signer(["locked"]), { interactive: false, log: (l) => logs.push(l) })).rejects.toThrow("still locked");
      await expect(unlockAgentKey(signer(["unlocked"]), { interactive: false, log: (l) => logs.push(l) })).resolves.toBeUndefined();
      await expect(unlockAgentKey(undefined)).resolves.toBeUndefined();
    } finally {
      delete process.env.CCD_SIGNER_UNLOCK_WAIT_SECONDS;
    }
    expect(logs.at(-1)).toBe("Agent key: in ccd-signer, unlocked.");
  });
});
