import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { AccountAddress, type AccountTransactionSignature, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import type { LoadedAccount } from "./config.js";
import { ReviewedAccountSigner, type ReviewingSigner } from "./reviewed-signer.js";

/** The Node side of reviewed signing: Concordium's `ccd-signer` CLI as the ReviewingSigner (see reviewed-signer.ts). */
type Run = (args: string[], timeoutMs: number) => Promise<string>;

/**
 * The kit needs a newer Node than Signet (>= 22.23.4) and its bins start with `#!/usr/bin/env node`.
 * Given an absolute bin path (e.g. inside an nvm Node), its folder goes first on the child's PATH, so the
 * signer runs on the Node it was installed with.
 */
export function signerEnv(bin: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const base = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
  return isAbsolute(bin) ? { ...base, PATH: [dirname(bin), base.PATH].filter(Boolean).join(delimiter) } : base;
}

const runCli =
  (bin: string): Run =>
  (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      // stdin is left to the terminal for any unlock prompt; artifacts go by file.
      const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 20, env: signerEnv(bin) }, (err, stdout, stderr) =>
        err ? reject(new Error(`ccd-signer failed: ${(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout),
      );
      child.stdin?.end();
    });

/** `ccd-signer` CLI (CCD Agent Kit). Each call writes the artifact to a private temp file. */
export class CcdSignerCli implements ReviewingSigner {
  private readonly run: Run;
  constructor(private readonly opts: { network: string; bin?: string; key?: string; timeoutMs?: number; run?: Run }) {
    this.run = opts.run ?? runCli(opts.bin ?? "ccd-signer");
  }

  private async withFile<T>(content: string, f: (path: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "signet-ccd-signer-"));
    const path = join(dir, "artifact.hex");
    writeFileSync(path, content, { mode: 0o600 });
    try {
      return await f(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async signTransaction(unsignedHex: string) {
    const out = await this.withFile(unsignedHex, (p) =>
      this.run(["--network", this.opts.network, "sign", "--input-file", p, "--role", "sender", ...(this.opts.key ? ["--key", this.opts.key] : [])], this.opts.timeoutMs ?? 120_000),
    );
    const r = JSON.parse(out) as { newSignature?: AccountTransactionSignature; roleSigned?: string };
    if (r.roleSigned !== "sender" || !r.newSignature || !Object.keys(r.newSignature).length) throw new Error("ccd_signer_no_sender_signature");
    return r.newSignature;
  }

  async signMessage(account: string, messageHex: string) {
    const out = await this.withFile(messageHex, (p) =>
      this.run(["--network", this.opts.network, "sign-message", "--account", account, "--input-file", p, "--format", "hex"], this.opts.timeoutMs ?? 120_000),
    );
    const r = JSON.parse(out) as { signature?: AccountTransactionSignature; account?: string; messageHex?: string };
    if (r.account !== account || r.messageHex?.toLowerCase() !== messageHex.toLowerCase() || !r.signature) throw new Error("ccd_signer_message_mismatch");
    return r.signature;
  }
}

type CallTool = (name: string, args: Record<string, unknown>) => Promise<{ structuredContent?: unknown; content?: unknown; isError?: boolean }>;

/**
 * `ccd-signer-mcp` (CCD Agent Kit) as a long-running stdio server: the way an unattended agent uses it.
 * Encrypted software keys are locked per signer process, so a person unlocks this running instance once
 * (`ccd-config-manager service signer unlock --instance <id>`); no password ever passes through Signet or MCP.
 * Until then every signature is refused with the signer's own "locked" message.
 */
export class CcdSignerMcp implements ReviewingSigner {
  private call?: Promise<CallTool>;
  private unlockHint = "ccd-config-manager service signer instances, then: ccd-config-manager service signer unlock --instance <id>";
  constructor(
    private readonly opts: {
      network: string;
      bin?: string;
      key?: string;
      callTool?: CallTool;
      onReady?: (status: string) => void;
      /** While the signer is locked, ask again until a person unlocks it, for up to this long (default: refuse at once). */
      unlockWaitMs?: number;
      onLocked?: (unlockCommand: string) => void;
      pollMs?: number;
    },
  ) {}

  private connect(): Promise<CallTool> {
    if (this.opts.callTool) return Promise.resolve(this.opts.callTool);
    this.call ??= (async () => {
      const [{ Client }, { StdioClientTransport }] = await Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js")]);
      const client = new Client({ name: "signet", version: "1" });
      const bin = this.opts.bin ?? "ccd-signer-mcp";
      await client.connect(new StdioClientTransport({ command: bin, env: { ...signerEnv(bin), CCD_NETWORK: this.opts.network }, stderr: "inherit" }));
      process.once("exit", () => void client.close());
      const status = await client.readResource({ uri: "ccd://signer/instance" }).catch(() => undefined);
      const text = (status?.contents?.[0] as { text?: string } | undefined)?.text;
      if (text) this.opts.onReady?.(text);
      const cmd = (() => {
        try {
          return (JSON.parse(text ?? "") as { unlockCommand?: string }).unlockCommand;
        } catch {
          return undefined;
        }
      })();
      if (cmd) this.unlockHint = cmd;
      return (name, args) => client.callTool({ name, arguments: args }) as never;
    })();
    return this.call;
  }

  private async tool(name: string, args: Record<string, unknown>) {
    const call = await this.connect();
    // A locked signer signed nothing, so asking again after a person unlocks it is safe.
    for (let told = false, until = Date.now() + (this.opts.unlockWaitMs ?? 0); ; ) {
      const r = await call(name, { network: this.opts.network, ...args });
      const text = ((r.content as { text?: string }[] | undefined) ?? []).map((c) => c.text ?? "").join(" ");
      if (r.isError && /(?<!un)locked/i.test(text) && Date.now() < until) {
        if (!told) this.opts.onLocked?.(this.unlockHint);
        told = true;
        await new Promise((res) => setTimeout(res, this.opts.pollMs ?? 3000));
        continue;
      }
      if (r.isError) throw new Error(`ccd-signer refused: ${text.slice(0, 300)}`);
      return (r.structuredContent ?? JSON.parse(text)) as Record<string, any>;
    }
  }

  async signTransaction(unsignedHex: string) {
    const r = await this.tool("sign_transaction", { transactionHex: unsignedHex, role: "sender", ...(this.opts.key ? { keys: [this.opts.key] } : {}), finalize: false });
    if (r.roleSigned !== "sender" || !r.newSignature || !Object.keys(r.newSignature).length) throw new Error("ccd_signer_no_sender_signature");
    return r.newSignature as AccountTransactionSignature;
  }

  async signMessage(account: string, messageHex: string) {
    const r = await this.tool("sign_message", { account, messageHex, returnInput: true });
    if (r.account !== account || String(r.messageHex ?? "").toLowerCase() !== messageHex.toLowerCase() || !r.signature) throw new Error("ccd_signer_message_mismatch");
    return r.signature as AccountTransactionSignature;
  }
}

/** An account whose key lives in ccd-signer. The SDK sees an ordinary AccountSigner. */
export function ccdSignerAccount(address: string, grpc: ConcordiumGRPCClient, signer: ReviewingSigner, threshold = 1): LoadedAccount {
  const accountAddress = AccountAddress.fromBase58(address);
  return {
    address,
    accountAddress,
    signer: new ReviewedAccountSigner(address, signer, () => grpc.getAccountInfo(accountAddress), threshold),
    privateKeyHex: "",
  };
}
