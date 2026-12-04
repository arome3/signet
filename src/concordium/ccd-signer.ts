import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { AccountAddress, type AccountTransactionSignature, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import type { LoadedAccount } from "./config.js";
import { ReviewedAccountSigner, type ReviewingSigner, type SignerState } from "./reviewed-signer.js";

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
type Conn = { call: CallTool; readStatus: () => Promise<string | undefined> };

/** The signer's `ccd://signer/instance` resource: { instanceId, status: "locked" | "unlocked", unlockCommand }. */
export function parseSignerStatus(text: string | undefined): SignerState {
  try {
    const j = JSON.parse(text ?? "") as { instanceId?: unknown; status?: unknown; unlockCommand?: unknown };
    return {
      holder: "ccd-signer",
      state: j.status === "locked" ? "locked" : j.status === "unlocked" ? "unlocked" : "unknown",
      instance: typeof j.instanceId === "string" ? j.instanceId : undefined,
      unlockCommand: typeof j.unlockCommand === "string" ? j.unlockCommand : undefined,
    };
  } catch {
    return { holder: "ccd-signer", state: "unknown" };
  }
}

/** Runs ccd-config-manager (next to the signer's bin) with the terminal attached, for its own password prompt. */
const runAttached =
  (bin: string) =>
  (args: string[]): Promise<number> =>
    new Promise((resolve) => {
      const child = spawn(bin, args, { stdio: "inherit", env: signerEnv(bin) });
      child.on("error", () => resolve(-1));
      child.on("exit", (code) => resolve(code ?? -1));
    });

/**
 * `ccd-signer-mcp` (CCD Agent Kit) as a long-running stdio server: the way an unattended agent uses it.
 * Encrypted software keys are locked per signer process, so a person unlocks this running instance once
 * (`ccd-config-manager service signer unlock --instance <id>`); no password ever passes through Signet or MCP.
 * Until then every signature is refused with the signer's own "locked" message.
 */
export class CcdSignerMcp implements ReviewingSigner {
  private conn?: Promise<Conn>;
  private unlockHint = "ccd-config-manager service signer instances, then: ccd-config-manager service signer unlock --instance <id>";
  constructor(
    private readonly opts: {
      network: string;
      bin?: string;
      key?: string;
      /** Tests: stand-ins for the MCP connection and for ccd-config-manager. */
      callTool?: CallTool;
      readStatus?: () => Promise<string | undefined>;
      runConfigManager?: (args: string[]) => Promise<number>;
      onReady?: (status: string) => void;
      /** While the signer is locked, ask again until a person unlocks it, for up to this long (default: refuse at once). */
      unlockWaitMs?: number;
      onLocked?: (unlockCommand: string) => void;
      pollMs?: number;
    },
  ) {}

  private connect(): Promise<Conn> {
    this.conn ??= (async (): Promise<Conn> => {
      let conn: Conn;
      if (this.opts.callTool) conn = { call: this.opts.callTool, readStatus: this.opts.readStatus ?? (async () => undefined) };
      else {
        const [{ Client }, { StdioClientTransport }] = await Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js")]);
        const client = new Client({ name: "signet", version: "1" });
        const bin = this.opts.bin ?? "ccd-signer-mcp";
        await client.connect(new StdioClientTransport({ command: bin, env: { ...signerEnv(bin), CCD_NETWORK: this.opts.network }, stderr: "inherit" }));
        process.once("exit", () => void client.close());
        conn = {
          call: (name, args) => client.callTool({ name, arguments: args }) as never,
          readStatus: async () => {
            const r = await client.readResource({ uri: "ccd://signer/instance" }).catch(() => undefined);
            return (r?.contents?.[0] as { text?: string } | undefined)?.text;
          },
        };
      }
      const text = await conn.readStatus();
      if (text) this.opts.onReady?.(text);
      const cmd = parseSignerStatus(text).unlockCommand;
      if (cmd) this.unlockHint = cmd;
      return conn;
    })();
    return this.conn;
  }

  private sleep() {
    return new Promise((res) => setTimeout(res, this.opts.pollMs ?? 3000));
  }

  async status(): Promise<SignerState> {
    const s = parseSignerStatus(await (await this.connect()).readStatus());
    if (s.unlockCommand) this.unlockHint = s.unlockCommand;
    return s;
  }

  async prepare(o: { interactive: boolean; waitMs: number; onWaiting?: (unlockCommand: string) => void; onStillLocked?: () => void }): Promise<SignerState> {
    let s = await this.status();
    if (s.state !== "locked") return s;
    const instance = s.instance;
    if (o.interactive && instance) {
      const bin = this.opts.bin ?? "ccd-signer-mcp";
      const run = this.opts.runConfigManager ?? runAttached(isAbsolute(bin) ? join(dirname(bin), "ccd-config-manager") : "ccd-config-manager");
      // Up to three tries at the signer's own password prompt (a mistyped password just asks again).
      for (let i = 0; i < 3 && s.state === "locked"; i++) {
        await run(["service", "signer", "unlock", "--instance", instance]);
        s = await this.status();
        if (s.state === "locked") o.onStillLocked?.();
      }
      if (s.state !== "locked") return s;
    }
    o.onWaiting?.(s.unlockCommand ?? this.unlockHint);
    for (const until = Date.now() + o.waitMs; s.state === "locked" && Date.now() < until; ) {
      await this.sleep();
      s = await this.status();
    }
    return s;
  }

  private async tool(name: string, args: Record<string, unknown>) {
    const { call } = await this.connect();
    // A locked signer signed nothing, so asking again after a person unlocks it is safe.
    for (let told = false, until = Date.now() + (this.opts.unlockWaitMs ?? 0); ; ) {
      const r = await call(name, { network: this.opts.network, ...args });
      const text = ((r.content as { text?: string }[] | undefined) ?? []).map((c) => c.text ?? "").join(" ");
      if (r.isError && /(?<!un)locked/i.test(text) && Date.now() < until) {
        if (!told) this.opts.onLocked?.(this.unlockHint);
        told = true;
        await this.sleep();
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
