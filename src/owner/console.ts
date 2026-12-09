import { directoryResponse } from "../core/httpsig.js";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomHex } from "../core/canonical.js";
import { buildDisputeFile, type DisputeFile } from "../core/dispute.js";
import { trustCardLink } from "../core/trustcard.js";
import type { RefusalAlertPolicy } from "./snapshot.js";
import { buildEvidencePack, evidenceMarkdown } from "../core/evidence.js";
import type { AuditLedger } from "../core/ledger.js";
import type { SignedMandate } from "../core/mandate.js";
import type { ApprovalCard, PresentationWallet } from "../core/types.js";
import type { WalletTxPlan } from "../concordium/stop.js";
import { existsSync, readFileSync } from "node:fs";
import { ownerSnapshot } from "./snapshot.js";
import { mandateHash } from "../core/mandate.js";
import type { WalletSignIn } from "../core/signin.js";
import { loopbackOnly, mountSignIn, needSession, needSessionAndToken, sessionOf, signInHttp } from "./signin-http.js";
import { money } from "./words.js";
import { ownerPageHtml } from "./page.js";
import { progressOf } from "./progress.js";

/** An ask that runs longer than this is cancelled (the model is waiting on nothing a person can answer faster). */
const ASK_TIME_LIMIT_MS = 6 * 60_000;
import type { Notify } from "./notify.js";
import { recentTrouble } from "../core/health.js";
import { reasonList } from "./words.js";
import { FAVICON_LINK } from "../core/brand.js";
import { AgentTokens, buySummary, connectedAgentServer } from "./agent-access.js";
import type { ShoppingToolbox } from "../agent/toolbox.js";

export type StopState = "active" | "revoked" | "expired" | "not_activated" | "none" | "unverifiable";

/** What the owner page needs from its surroundings: the mock chain offline, Concordium testnet live. */
export interface OwnerBackend {
  agentName: string;
  network: string;
  decimals: number;
  mandate: SignedMandate;
  /** The agent's ledger, read fresh on every call (a live run may be appending from another process). */
  ledger(): AuditLedger;
  /**
   * The owner's other agents (e.g. an external agent bound in CIS-8), each with its own log and mandate. Their
   * orders are listed too, labelled; the allowance and alerts stay this agent's.
   */
  otherAgents?: () => { label: string; mandate: SignedMandate; ledger: AuditLedger }[];
  explorer?: (tx: string) => string;
  /** When the page raises the refusal-rate alert (default: 3 or more refusals, at least half of attempts, in 60 minutes). */
  refusalAlert?: RefusalAlertPolicy;
  /** The public verifier (e.g. https://signet.arnen.ai): each paid order links to its trust card there. */
  verifierUrl?: string;
  /** The mandate credential's status, read from chain. */
  credentialStatus(): Promise<StopState>;
  /** Stop: revoke the mandate credential. Resume: restore it. Return the transaction hash, if any. */
  stop?(): Promise<string | undefined>;
  resume?(): Promise<string | undefined>;
  /** Stop and Resume signed in the owner's own wallet: the server plans and dry-runs, the wallet signs. */
  walletTx?: { plan(kind: "stop" | "resume"): Promise<WalletTxPlan>; settle(kind: "stop" | "resume", tx: string): Promise<string> };
  /** Things the owner can ask the agent to do from the page; each run returns a one-line outcome. */
  /** Tasks the page offers, grouped by what Signet will do; `amount` is the basket at list price (atomic units). */
  tasks?: { id: string; label: string; detail?: string; group?: string; shop?: string; outcome?: string; amount?: string }[];
  runTask?(id: string): Promise<string>;
  /**
   * The owner's own words to the agent (a language model with Signet's shopping tools only). Present only when
   * the server has model credentials. `onText` gets the model's narration; `abort` cancels the run.
   */
  ask?(text: string, opts: { onText: (s: string) => void; abort: AbortController }): Promise<string>;
  /**
   * Connected agents: other apps (Claude Code, Cursor, a company bot) shop through this agent over MCP at
   * /mcp, each with a token the owner creates and can revoke. `toolbox` builds the same tools the agent uses;
   * `tokensFile` keeps the token hashes across restarts.
   */
  connect?: { toolbox: () => ShoppingToolbox; tokensFile?: string };
  /** "What would the agent do?": a task checked against the owner's rules, with nothing bought or written. */
  previewTask?(id: string): unknown;
  /** The order's signed dispute file (with the merchant's receipt proof and clearing record). Default: unsigned, from the ledger alone. */
  disputeFile?(orderId: string): Promise<DisputeFile>;
  /** Where the agent's payment key is held and whether it can sign now (live: key file or ccd-signer). */
  agentKey?(): Promise<AgentKeyState>;
  /** The agent's own account and what it holds of the payment asset (atomic units), read from chain. */
  agentWallet?(): Promise<{ address: string; balance: string; asset: string }>;
  /** Where the owner can get more of the asset (e.g. a testnet faucet), shown with a low balance. */
  topUpUrl?: string;
  /** The agent's request-signing seed (its credential holder key), to sign the key directory response. */
  agentKeySeed?(): string | undefined;
  /** The agent's badge as anyone can read it on chain: whether it is active and the rules fingerprint it publishes. */
  badgeStatus?(): Promise<{ active: boolean; mandateHash?: string }>;
  /** Explorer pages for the signed-out seal's checks (the badge registry, the Stop switch's credential registry). */
  publicLinks?: { badge?: string; stop?: string };
}

/**
 * What the signed-out page shows: only facts anyone can already read on chain. A check that could not be read
 * is `null` (the page shows it as unread, never as passed).
 */
export interface PublicSeal {
  agentName: string;
  network: string;
  /** Fingerprint of the signed mandate this page enforces. */
  mandateHash: string;
  owner: string;
  badgeActive: boolean | null;
  /** The badge publishes this page's mandate fingerprint. */
  rulesMatch: boolean | null;
  stop: StopState;
  key: AgentKeyState["state"] | null;
  /** When the agent's last payment settled (time only: amounts and shops stay private). */
  lastPaid?: string;
  links: { badge?: string; stop?: string };
}

/** The agent's payment key: a key file on the machine, or Concordium's ccd-signer (locked until a person unlocks it). */
export interface AgentKeyState {
  holder: "file" | "ccd-signer";
  state: "locked" | "unlocked" | "unknown";
  unlockCommand?: string;
}

/** Something waiting for the owner: a proof in their own wallet, or (offline) a plain confirmation. */
interface Pending {
  id: string;
  kind: "wallet" | "confirm";
  title: string;
  text: string;
  card?: ApprovalCard;
  request?: unknown;
  at: string;
  /** No answer by then means no (the page shows the time). */
  expiresAt: string;
  /** The task the owner gave the agent that led to this question, if one was running. */
  asked?: { label: string; at: string };
  done: (answer: { presentation?: unknown; approved?: boolean }) => void;
}

const APPROVAL_TIMEOUT_MS = 10 * 60_000;
/** How long one chain read may hold up the owner page before the last known value is shown. */
const STATE_READ_MS = 4_000;
/** The public seal is read from chain at most this often, however many people open the page. */
const SEAL_CACHE_MS = 20_000;
/** How often the server checks the agent's wallet for the low-balance notice, page open or not. */
const WALLET_CHECK_MS = 5 * 60_000;

/** `p`, or `fallback()` once `ms` have passed (p keeps running and still updates what it updates). */
function within<T>(p: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((r) => (t = setTimeout(() => r(fallback()), ms)))]).finally(() => clearTimeout(t));
}

/**
 * The owner page: the allowance, the Stop switch, and every order with its merchant, approval, payment,
 * refund and evidence pack. Without sign-in it is for this machine only (loopback hosts), and state-changing
 * calls need a per-run token sent in a header, so another website open in the same browser cannot press Stop
 * (or Resume) through a cross-site request. With `signIn` (a public host) the owner signs in with their
 * Concordium wallet: reads need the session, writes also its anti-forgery token, and no token is in the page.
 */
export class OwnerConsole implements PresentationWallet {
  private server?: Server;
  private readonly token = randomHex(16);
  private busy = false;
  private readonly pending = new Map<string, Pending>();
  private readonly activity: { at: string; text: string; tone?: "ok" | "bad" }[] = [];
  private running?: string;
  private runningSince?: string;
  /** The agent's balance, read at most every 20 s (and again after each task): chain reads are rationed. */
  private toldLow = false;
  /** Grows with every activity note (the list itself is capped, so its length stops changing). */
  private notes = 0;
  private readonly last: { credential?: StopState; key?: AgentKeyState } = {};
  private seal?: { at: number; v: Promise<PublicSeal> };
  private wallet?: { at: number; v: { address: string; balance: string; asset: string } | { unreadable: true } };
  /** The last task the owner gave, kept after it ends so the page can show how it went. */
  private run?: { task: string; taskId: string; since: string; ended?: string; result?: string; ok?: boolean; said?: string; via?: string };
  private tokenStore?: AgentTokens;
  /**
   * Per-app access, made on first use: the live app fills in its backend (connect included) after the page
   * exists, so deciding in the constructor would leave connections off for good.
   */
  private get tokens(): AgentTokens | undefined {
    if (!this.tokenStore && this.b.connect) this.tokenStore = new AgentTokens(this.b.connect.tokensFile);
    return this.tokenStore;
  }
  /** One toolbox per connected app, so its offer handles survive between requests. */
  private readonly boxes = new Map<string, ShoppingToolbox>();
  /** Cancels the running ask, if one is running. */
  private askAbort?: AbortController;

  constructor(
    private readonly b: OwnerBackend,
    /** notify: phone messages for the owner (approvals waiting, wallet low); pageUrl: where they link. */
    private readonly opts: { signIn?: WalletSignIn; notify?: Notify; pageUrl?: string } = {},
  ) {}

  app() {
    const app = express();
    app.disable("x-powered-by");
    const auth = this.opts.signIn ? signInHttp(this.opts.signIn) : undefined;
    if (!auth) app.use(loopbackOnly);
    app.use(express.json({ limit: "512kb" }));
    app.use((_req, res, next) => {
      // 'wasm-unsafe-eval': the Concordium wallet's injected provider compiles WebAssembly in the page.
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' wss://relay.walletconnect.org wss://relay.walletconnect.com https://verify.walletconnect.org https://verify.walletconnect.com https://pulse.walletconnect.org; frame-src https://verify.walletconnect.org https://verify.walletconnect.com; img-src 'self' data:",
      );
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "no-referrer");
      next();
    });
    const guard = auth
      ? needSessionAndToken(auth, "x-signet-owner")
      : (req: express.Request, res: express.Response, next: express.NextFunction) =>
          req.get("x-signet-owner") === this.token ? next() : res.status(403).json({ error: "missing_owner_token" });
    // Private reads (orders, approvals, evidence): a signed-in owner, when the page is public.
    const read = auth ? needSession(auth) : (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
    if (auth) mountSignIn(app, auth);

    // Public: what anyone can check on chain about the agent, for the signed-out page. Nothing private.
    app.get("/api/seal", async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json(await this.publicSeal());
    });
    app.get("/", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.type("html").send(ownerPageHtml(auth ? undefined : this.token, this.b.agentName, this.walletBundle() !== undefined));
    });
    // The page's wallet helper (built by `npm run web:owner`): builds the typed contract update for the wallet.
    app.get("/owner-wallet.js", (_req, res) => {
      const f = this.walletBundle();
      if (!f) return res.status(404).type("text/plain").send("not built: npm run web:owner");
      res.type("application/javascript").send(readFileSync(f));
    });
    app.post("/api/wallet-tx/:kind/plan", guard, async (req, res) => {
      const kind = req.params.kind;
      if (!this.b.walletTx || (kind !== "stop" && kind !== "resume")) return res.status(404).json({ error: "not_available" });
      try {
        res.json(await this.b.walletTx.plan(kind));
      } catch (e) {
        res.status(409).json({ error: String((e as Error).message ?? e).slice(0, 200) });
      }
    });
    app.post("/api/wallet-tx/:kind/settle", guard, async (req, res) => {
      const kind = req.params.kind;
      const tx = String((req.body as { tx?: unknown })?.tx ?? "");
      if (!this.b.walletTx || (kind !== "stop" && kind !== "resume")) return res.status(404).json({ error: "not_available" });
      await this.act(res, async () => {
        const h = await this.b.walletTx!.settle(kind, tx);
        this.note(kind === "stop" ? "You stopped the agent everywhere, signed in your wallet." : "You resumed the agent, signed in your wallet.", kind === "stop" ? "bad" : "ok");
        return h;
      });
    });
    // Live push: a nudge whenever something the owner sees changed (a ledger entry, an approval, a task
    // starting or ending), checked in memory every 400 ms; the page then reads /api/state. Instant, and far
    // fewer state reads (each costs chain reads) than polling every 2 s. The page still polls slowly as a fallback.
    app.get("/api/events", read, (req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 3000\n\n");
      let last = this.changeMark();
      let beat = 0;
      const t = setInterval(() => {
        // Signed out or expired: the stream ends too (it says nothing, but it shows when the agent is busy).
        if (auth && !sessionOf(auth, req)) return clearInterval(t), res.end();
        const now = this.changeMark();
        if (now !== last) (last = now), res.write("event: change\ndata: {}\n\n");
        else if (++beat >= 50) (beat = 0), res.write(": keep-alive\n\n");
      }, 400);
      t.unref?.();
      req.on("close", () => clearInterval(t));
    });
    app.get("/api/state", read, async (_req, res) => {
      try {
        res.json(await this.state());
      } catch (e) {
        res.status(500).json({ error: String((e as Error).message ?? e).slice(0, 200) });
      }
    });
    app.post("/api/stop", guard, (_req, res) => this.act(res, this.b.stop));
    app.post("/api/resume", guard, (_req, res) => this.act(res, this.b.resume));
    app.post("/api/approvals/:id", guard, (req, res) => {
      const p = this.pending.get(req.params.id);
      if (!p) return res.status(404).json({ error: "unknown_or_answered" });
      this.pending.delete(p.id);
      const body = (req.body ?? {}) as { presentation?: unknown; approved?: boolean };
      const ok = p.kind === "wallet" ? Boolean(body.presentation && typeof body.presentation === "object") : body.approved === true;
      this.note(`${ok ? "You approved" : "You declined"}: ${this.label(p)}.`, ok ? "ok" : "bad");
      p.done(ok ? body : {});
      res.json({ ok: true });
    });
    app.post("/api/preview/:id", guard, (req, res) => {
      if (!this.b.previewTask || !this.b.tasks?.some((x) => x.id === req.params.id)) return res.status(404).json({ error: "unknown_task" });
      try {
        res.json(this.b.previewTask(req.params.id));
      } catch (e) {
        res.status(500).json({ error: String((e as Error).message ?? e).slice(0, 160) });
      }
    });
    app.post("/api/tasks/:id", guard, (req, res) => {
      const t = this.b.tasks?.find((x) => x.id === req.params.id);
      if (!t || !this.b.runTask) return res.status(404).json({ error: "unknown_task" });
      if (this.running) return res.status(409).json({ error: "busy" });
      const runTask = this.b.runTask.bind(this.b);
      this.startRun(t.label, t.id, `You asked ${this.b.agentName}: ${t.label}.`, () => runTask(t.id));
      res.json({ started: true });
    });
    // The owner's own words: the model chooses among signed offers; Signet checks every payment exactly as for a task.
    app.post("/api/ask", guard, (req, res) => {
      if (!this.b.ask) return res.status(404).json({ error: "ask_unavailable" });
      const text = typeof req.body?.text === "string" ? req.body.text.replace(/\s+/g, " ").trim() : "";
      if (text.length < 2 || text.length > 300) return res.status(400).json({ error: "Say what to buy in 2 to 300 characters." });
      if (this.running) return res.status(409).json({ error: "busy" });
      const ask = this.b.ask.bind(this.b);
      const abort = new AbortController();
      this.askAbort = abort;
      const timer = setTimeout(() => abort.abort(), ASK_TIME_LIMIT_MS);
      this.startRun(`“${text}”`, "ask", `You asked ${this.b.agentName}: “${text}”.`, () =>
        ask(text, { abort, onText: (s) => this.run && (this.run.said = s.replace(/\s+/g, " ").slice(0, 400)) }).finally(() => {
          clearTimeout(timer);
          if (this.askAbort === abort) this.askAbort = undefined;
        }),
      );
      res.json({ started: true });
    });
    app.post("/api/ask/cancel", guard, (_req, res) => {
      if (!this.askAbort) return res.status(409).json({ error: "nothing_to_cancel" });
      this.askAbort.abort();
      res.json({ cancelled: true });
    });
    // Connected agents (MCP over Streamable HTTP, stateless). Bearer token per app; no valid token, no tools.
    app.post("/mcp", async (req, res) => {
      const who = this.tokens?.check(req.get("authorization"));
      if (!who) return res.status(401).set("WWW-Authenticate", 'Bearer realm="signet"').json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized: create a token on the owner page" }, id: null });
      let tb = this.boxes.get(who.id);
      if (!tb) this.boxes.set(who.id, (tb = this.b.connect!.toolbox()));
      const box = tb;
      const server = connectedAgentServer({
        agentName: this.b.agentName,
        toolbox: box,
        buy: async (items) => {
          if (this.running) return { error: `${this.b.agentName} is busy with another purchase; try again in a minute.` };
          if (!this.tokens?.list().some((t) => t.id === who.id)) return { error: "This app's access was revoked by the owner." };
          const what = items.map((i) => `${i.qty} × ${box.offer(i.handle)?.title ?? i.handle}`).join(", ");
          let out: Awaited<ReturnType<ShoppingToolbox["buy"]>> = [];
          await this.startRun(`Buy ${what}`, "connected", `${who.label} asked ${this.b.agentName} to buy ${what}.`, async () => {
            out = await box.buy(items, { via: who.label });
            return buySummary(out);
          }, who.label);
          return out;
        },
      });
      const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => void transport.close().then(() => server.close()));
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (e) {
        if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String((e as Error).message ?? e).slice(0, 200) }, id: null });
      }
    });
    const noSession = (_req: express.Request, res: express.Response) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless, use POST." }, id: null });
    app.get("/mcp", noSession);
    app.delete("/mcp", noSession);
    // The owner manages which apps may shop through the agent.
    app.post("/api/agents", guard, (req, res) => {
      if (!this.tokens) return res.status(404).json({ error: "connect_unavailable" });
      try {
        const { info, token } = this.tokens.create(String(req.body?.label ?? ""));
        this.note(`You connected ${info.label}: it can ask ${this.b.agentName} to buy, under your rules.`);
        res.json({ ...info, token });
      } catch (e) {
        res.status(400).json({ error: (e as Error).message });
      }
    });
    app.post("/api/agents/:id/revoke", guard, (req, res) => {
      const t = this.tokens?.list().find((x) => x.id === req.params.id);
      if (!t || !this.tokens!.revoke(t.id)) return res.status(404).json({ error: "unknown_app" });
      this.boxes.delete(t.id);
      this.note(`You disconnected ${t.label}.`);
      res.json({ revoked: true });
    });
    // The agent's Web Bot Auth key directory: the URL its Signature-Agent header names (a public host serves
    // the same response in production; this one is for the local run and tests).
    const directory = (req: express.Request, res: express.Response) => {
      const pub = this.b.mandate.mandate.credential?.holderKey;
      if (!pub) return res.status(404).type("text/plain").send("No agent key.");
      const d = directoryResponse(String(req.headers.host ?? ""), pub, this.b.agentKeySeed?.());
      res.set(d.headers).send(d.body);
    };
    app.get("/.well-known/http-message-signatures-directory", directory);
    app.get("/agents/:badge", (req, res) => (req.params.badge === this.b.mandate.mandate.agent ? directory(req, res) : res.status(404).type("text/plain").send("No such agent.")));
    app.get("/evidence/:orderId", read, (req, res) => {
      const found = this.findOrder(req.params.orderId);
      if (!found) return res.status(404).type("text/plain").send("No such order.");
      const md = evidenceMarkdown(buildEvidencePack(found.ledger, req.params.orderId, { mandate: found.mandate }), this.b.decimals);
      res.type("html").send(evidenceHtml(req.params.orderId, md));
    });
    app.get("/dispute/:orderId", read, async (req, res) => {
      const id = req.params.orderId;
      const found = this.findOrder(id);
      if (!found) return res.status(404).type("text/plain").send("No such order.");
      try {
        // The signed dispute file is this agent's; another agent's order gets the unsigned file from its own log.
        const file =
          found.own && this.b.disputeFile
            ? await this.b.disputeFile(id)
            : await buildDisputeFile(found.ledger, id, { side: "agent", badge: found.mandate.mandate.agent, mandate: found.mandate });
        res.setHeader("Content-Disposition", `attachment; filename="signet-dispute-${id.replace(/[^A-Za-z0-9_-]/g, "")}.json"`);
        res.type("application/json").send(JSON.stringify(file, null, 2));
      } catch (e) {
        res.status(502).type("text/plain").send(String((e as Error).message ?? e).slice(0, 200));
      }
    });
    return app;
  }

  /** The log and mandate holding this order: this agent's, or one of the owner's other agents'. */
  private findOrder(orderId: string): { ledger: AuditLedger; mandate: SignedMandate; own: boolean } | undefined {
    const own = this.b.ledger();
    if (own.all.some((e) => e.orderId === orderId)) return { ledger: own, mandate: this.b.mandate, own: true };
    for (const a of this.b.otherAgents?.() ?? []) if (a.ledger.all.some((e) => e.orderId === orderId)) return { ledger: a.ledger, mandate: a.mandate, own: false };
    return undefined;
  }

  private walletBundle(): string | undefined {
    const f = process.env.OWNER_WALLET_BUNDLE ?? "dist/owner/owner-wallet.js";
    return existsSync(f) ? f : undefined;
  }

  private async act(res: express.Response, fn: (() => Promise<string | undefined>) | undefined) {
    if (!fn) return res.status(404).json({ error: "not_available" });
    if (this.busy) return res.status(409).json({ error: "busy" });
    this.busy = true;
    try {
      const tx = await fn.call(this.b);
      res.json({ ok: true, tx, explorer: tx && this.b.explorer ? this.b.explorer(tx) : undefined });
    } catch (e) {
      res.status(502).json({ error: String((e as Error).message ?? e).slice(0, 200) });
    } finally {
      this.busy = false;
    }
  }

  async state() {
    // Slow chain reads must not freeze the page (approvals included): each gets a few seconds, then the last
    // value it had (or "unverifiable" / "unknown", never a guess that something is fine).
    const [credential, agentKey, wallet] = await Promise.all([
      within(this.b.credentialStatus().then((v) => (this.last.credential = v)), STATE_READ_MS, () => this.last.credential ?? ("unverifiable" as StopState)).catch((): StopState => "unverifiable"),
      this.b.agentKey ? within(this.b.agentKey().then((v) => (this.last.key = v)), STATE_READ_MS, () => this.last.key ?? ({ holder: "ccd-signer", state: "unknown" } as AgentKeyState)).catch((): AgentKeyState => ({ holder: "ccd-signer", state: "unknown" })) : undefined,
      within(this.agentWallet(), STATE_READ_MS, () => this.wallet?.v),
    ]);
    const ledger = this.b.ledger();
    const own = ownerSnapshot(ledger.all, this.b.mandate, new Date(), this.b.refusalAlert);
    own.orders = withItems(own.orders, ledger);
    // Orders by the owner's other agents, labelled, newest first with this agent's.
    const others = (this.b.otherAgents?.() ?? []).flatMap((a) => withItems(ownerSnapshot(a.ledger.all, a.mandate, new Date()).orders, a.ledger).map((o) => ({ ...o, by: a.label })));
    const snap = others.length ? { ...own, orders: [...own.orders, ...others].sort((a, b) => (a.at < b.at ? 1 : -1)) } : own;
    const explorer = this.b.explorer;
    return {
      ...snap,
      agentName: this.b.agentName,
      network: this.b.network,
      decimals: this.b.decimals,
      credentialState: credential,
      agentKey,
      canStop: Boolean(this.b.stop),
      walletStop: Boolean(this.b.walletTx) && this.walletBundle() !== undefined,
      tasks: (this.b.tasks ?? []).map((t) => ({ ...t, running: this.running === t.id })),
      canAsk: Boolean(this.b.ask),
      connected: this.tokens?.list(),
      others: (this.b.otherAgents?.() ?? []).map((x) => ({ label: x.label })),
      mcpUrl: this.tokens ? (this.opts.pageUrl ? this.opts.pageUrl.replace(/\/+$/, "") : "") + "/mcp" : undefined,
      busy: Boolean(this.running),
      wallet,
      health: recentTrouble(),
      topUpUrl: this.b.topUpUrl && /^https:\/\//.test(this.b.topUpUrl) ? this.b.topUpUrl : undefined,
      progress: this.run
        ? { ...progressOf(this.run, this.allLedgers().flatMap((l) => l.all), { decimals: this.b.decimals, waitingForOwner: this.pending.size > 0, explorer: this.b.explorer }), said: this.run.said, via: this.run.via }
        : undefined,
      approvals: [...this.pending.values()].map(({ done: _d, ...p }) => p),
      activity: this.activity.slice(-12).reverse(),
      links: explorer
        ? Object.fromEntries(snap.orders.flatMap((o) => [o.paymentTx && [o.paymentTx, explorer(o.paymentTx)], o.refund?.tx && [o.refund.tx, explorer(o.refund.tx)]].filter(Boolean) as [string, string][]))
        : {},
      trustLinks: this.b.verifierUrl
        ? Object.fromEntries(
            snap.orders.flatMap((o) => {
              const origin = o.receipt?.merchantUrl && /^https:\/\//.test(o.receipt.merchantUrl) ? new URL(o.receipt.merchantUrl).origin : undefined;
              return o.receipt ? [[o.orderId, trustCardLink(this.b.verifierUrl!, o.receipt.hash, origin)]] : [];
            }),
          )
        : {},
    };
  }

  /** Read from chain at most every SEAL_CACHE_MS; every read is bounded and fails closed to `null`. */
  publicSeal(): Promise<PublicSeal> {
    if (this.seal && Date.now() - this.seal.at < SEAL_CACHE_MS) return this.seal.v;
    const m = this.b.mandate.mandate, hash = mandateHash(m);
    const v = (async (): Promise<PublicSeal> => {
      const [badge, stop, key] = await Promise.all([
        this.b.badgeStatus ? within(this.b.badgeStatus(), 2 * STATE_READ_MS, () => undefined).catch(() => undefined) : undefined,
        within(this.b.credentialStatus(), STATE_READ_MS, (): StopState => "unverifiable").catch((): StopState => "unverifiable"),
        this.b.agentKey ? within(this.b.agentKey(), STATE_READ_MS, () => undefined).catch(() => undefined) : undefined,
      ]);
      const paid = this.allLedgers().flatMap((l) => l.all).filter((e) => e.type === "payment_settled").map((e) => e.ts).sort();
      return {
        agentName: this.b.agentName,
        network: this.b.network,
        mandateHash: hash,
        owner: m.owner,
        badgeActive: badge ? badge.active : null,
        rulesMatch: badge ? badge.mandateHash === hash : null,
        stop,
        key: this.b.agentKey ? (key?.state ?? null) : "unlocked",
        lastPaid: paid.at(-1),
        links: this.b.publicLinks ?? {},
      };
    })();
    this.seal = { at: Date.now(), v };
    // A failed read is not cached for the full window: the next visitor reads again.
    v.then((s) => { if (s.badgeActive === null || s.stop === "unverifiable") this.seal = { at: Date.now() - SEAL_CACHE_MS + 3_000, v }; });
    return v;
  }

  private allLedgers() {
    return [this.b.ledger(), ...(this.b.otherAgents?.() ?? []).map((a) => a.ledger)];
  }

  /** A cheap fingerprint of what the owner page shows that can change without a chain read. */
  private changeMark(): string {
    const ledgers = this.allLedgers().map((l) => l.all.length).join(",");
    const h = recentTrouble().map((t) => t.service + t.count).join(",");
    return [ledgers, [...this.pending.keys()].join(","), this.notes, this.running ?? "", this.run?.ended ?? "", h].join("|");
  }

  /** One balance read at a time; the page and the low-balance check share it. */
  private walletRead?: Promise<unknown>;
  private agentWallet(): Promise<Awaited<ReturnType<NonNullable<OwnerBackend["agentWallet"]>>> | { unreadable: true } | undefined> {
    if (!this.b.agentWallet) return Promise.resolve(undefined);
    if (this.wallet && Date.now() - this.wallet.at <= 20_000) return Promise.resolve(this.wallet.v);
    return (this.walletRead ??= this.readWallet().finally(() => (this.walletRead = undefined))) as Promise<never>;
  }

  private async readWallet() {
    {
      const v = await this.b.agentWallet!().catch(() => ({ unreadable: true as const }));
      this.wallet = { at: Date.now(), v };
      // Below one payment under the rules: tell the owner once, and again only after it was topped up.
      if ("balance" in v) {
        const low = BigInt(v.balance) < BigInt(this.b.mandate.mandate.perPaymentLimit);
        if (low && !this.toldLow && this.opts.notify) {
          const limit = money(this.b.mandate.mandate.perPaymentLimit, this.b.decimals, v.asset);
          void this.opts.notify({ text: `${this.b.agentName}'s wallet is low: ${money(v.balance, this.b.decimals, v.asset)} left, less than your one-payment limit (${limit}). Send ${v.asset} to ${v.address} so ${this.b.agentName} can keep buying.`, link: this.opts.pageUrl ? { label: "Open owner page", url: this.opts.pageUrl } : undefined }).catch(() => undefined);
        }
        this.toldLow = low;
      }
    }
    return this.wallet.v;
  }

  /** The owner's wallet, through this page: the request waits here until the owner proves it in the wallet. */
  present(request: unknown, display: { title: string; text: string; card?: ApprovalCard }): Promise<unknown | undefined> {
    return this.ask("wallet", display, request).then((a) => a.presentation);
  }

  /** Offline: the owner confirms on the page (the mock wallet then makes the proof). */
  confirm(display: { title: string; text: string; card?: ApprovalCard }): Promise<boolean> {
    return this.ask("confirm", display).then((a) => a.approved === true);
  }

  private ask(kind: Pending["kind"], display: { title: string; text: string; card?: ApprovalCard }, request?: unknown) {
    return new Promise<{ presentation?: unknown; approved?: boolean }>((resolve) => {
      const id = randomHex(12);
      const now = Date.now();
      const task = this.running ? this.b.tasks?.find((t) => t.id === this.running) : undefined;
      const asked = task ? { label: task.label, at: this.runningSince ?? new Date(now).toISOString() } : undefined;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          this.note(`Not answered in time: ${this.label(display)}.`, "bad");
          resolve({});
        }
      }, APPROVAL_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { id, kind, ...display, request, at: new Date(now).toISOString(), expiresAt: new Date(now + APPROVAL_TIMEOUT_MS).toISOString(), ...(asked ? { asked } : {}), done: (a) => (clearTimeout(timer), resolve(a)) });
      this.note(`Waiting for you: ${this.label(display)}.`);
      this.tell(display, new Date(now + APPROVAL_TIMEOUT_MS));
    });
  }

  /** The approval, on the owner's phone: what, why, by when, and a button to the page. Best effort. */
  private tell(display: { title: string; card?: ApprovalCard }, until: Date) {
    if (!this.opts.notify) return;
    const c = display.card, A = this.b.agentName;
    const why = c?.reasons?.length ? ` It is ${reasonList(c.reasons)}.` : "";
    const step = c?.step ? ` (step ${c.step.n} of ${c.step.of})` : "";
    const hhmm = until.toISOString().slice(11, 16);
    const where = c?.kind === "person" ? "Confirm in the Concordium ID app on your phone" : "Approve or decline on your owner page, in the Concordium Browser Wallet (on your computer)";
    const text = `${A} asks you${step}: ${this.label(display)}.${why} ${where} by ${hhmm} UTC. No answer means no.`;
    void this.opts.notify({ text, link: this.opts.pageUrl ? { label: "Open approval", url: this.opts.pageUrl } : undefined }).catch(() => undefined);
  }

  /** "FreshMart, 22.40 USDR", "refund request to FreshMart, 3.20 USDR", "age check (18+)". */
  private label(d: { title: string; card?: ApprovalCard }): string {
    const c = d.card;
    if (!c) return d.title;
    const amount = c.amount && c.asset ? `, ${money(c.amount, this.b.decimals, c.asset)}` : "";
    if (c.kind === "age") return `age check (${c.reasons[0]?.split(":")[1] ?? "18"}+)`;
    if (c.kind === "refund") return `refund request to ${c.merchant ?? "the merchant"}${amount}`;
    if (c.kind === "person") return `ID app confirmation for ${c.merchant ?? "a merchant"}${amount}`;
    return `${c.merchant ?? "a merchant"}${amount}`;
  }


  /** Runs one task or ask as "the run" the page follows; its outcome is noted and approvals it raised are closed. */
  private startRun(task: string, taskId: string, asked: string, go: () => Promise<string>, via?: string): Promise<void> {
    this.running = taskId;
    this.runningSince = new Date().toISOString();
    const run: NonNullable<OwnerConsole["run"]> = { task, taskId, since: this.runningSince, ...(via ? { via } : {}) };
    this.run = run;
    this.note(asked);
    const end = (result: string, ok: boolean) => Object.assign(run, { ended: new Date().toISOString(), result, ok });
    return go()
      .then((r) => {
        // Money moved in this run: never "Not done", whatever the wording says about what followed.
        const paid = this.allLedgers().some((l) => l.all.some((e) => e.type === "payment_settled" && e.ts >= run.since));
        const ok = paid || !/refused|declined|not /i.test(r);
        this.note(r, ok ? "ok" : "bad");
        end(r, ok);
      })
      .catch((e) => {
        const r = `${task}: failed (${String((e as Error).message ?? e).slice(0, 120)}).`;
        this.note(r, "bad");
        end(r, false);
      })
      .finally(() => {
        // An approval this run raised cannot outlive it (the agent has stopped waiting for it).
        for (const p of [...this.pending.values()]) if (p.asked?.at === run.since && this.pending.delete(p.id)) p.done({});
        this.running = undefined;
        this.wallet = undefined;
        void this.agentWallet();
      });
  }

  private note(text: string, tone?: "ok" | "bad") {
    this.notes++;
    this.activity.push({ at: new Date().toISOString(), text, tone });
    if (this.activity.length > 50) this.activity.shift();
  }

  /** Listens on loopback by default; any other interface needs wallet sign-in (fail closed). */
  async start(port = 4040, host = "127.0.0.1"): Promise<string> {
    if (!this.opts.signIn && !/^(127\.0\.0\.1|localhost|::1)$/.test(host)) throw new Error(`refusing to serve the owner page on ${host} without wallet sign-in`);
    await new Promise<void>((r) => (this.server = this.app().listen(port, host, () => r())));
    // The low-wallet notice must reach the owner when the page is closed too.
    if (this.opts.notify && this.b.agentWallet) {
      this.walletTimer = setInterval(() => {
        this.wallet = undefined;
        void this.agentWallet();
      }, WALLET_CHECK_MS);
      this.walletTimer.unref?.();
    }
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  private walletTimer?: ReturnType<typeof setInterval>;
  close() {
    clearInterval(this.walletTimer);
    for (const p of this.pending.values()) p.done({});
    this.pending.clear();
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

/**
 * Each order's lines (what was bought, how many, at what unit price), from the order the agent kept privately
 * in its own log. Shown only to the signed-in owner; an erased record (right to erasure) simply has no lines.
 */
function withItems<T extends { orderId: string; items?: { name: string; qty: number; unitPrice: string }[] }>(orders: T[], ledger: AuditLedger): T[] {
  const lines = new Map<string, { name: string; qty: number; unitPrice: string }[]>();
  for (const e of ledger.all) {
    if (e.type !== "request" || !e.orderId || lines.has(e.orderId)) continue;
    const rec = ledger.privateRecord(e.seq)?.record as { lines?: { name?: unknown; sku?: unknown; qty?: unknown; unitPrice?: unknown }[] } | undefined;
    if (!Array.isArray(rec?.lines)) continue;
    lines.set(e.orderId, rec.lines.map((l) => ({ name: String(l.name ?? l.sku ?? "item"), qty: Number(l.qty) || 1, unitPrice: String(l.unitPrice ?? "") })));
  }
  return orders.map((o) => (lines.has(o.orderId) ? { ...o, items: lines.get(o.orderId) } : o));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Signet design system tokens (light and dark), from the design system's tokens.json. */
export const TOKENS = `
:root{--vellum:#f4f5f1;--raised:#fff;--line:#c9cfc6;--line-strong:#7c8781;--ink:#121a17;--muted:#55605a;--jasper:#1d4a3d;--jasper-soft:#dce8e2;--on-jasper:#f4f5f1;--brass:#7a5c17;--verified:#1c6a86;--verified-soft:#ddeef4;--warning:#8f5300;--warning-soft:#f5e7d2;--danger:#b3261e;--danger-soft:#f7e0dd;--cblue:#2667ff;--shadow:0 1px 2px rgba(18,26,23,.06),0 8px 24px rgba(18,26,23,.06);--impress:inset 0 1px 2px rgba(18,26,23,.18)}
@media (prefers-color-scheme:dark){:root{--vellum:#0f1513;--raised:#18201d;--line:#3a4641;--line-strong:#6b7772;--ink:#e9ede8;--muted:#a3ada7;--jasper:#86c7ab;--jasper-soft:#1e3a31;--on-jasper:#0f1513;--brass:#d7b45e;--verified:#6cc3e0;--verified-soft:#12313b;--warning:#f0b45a;--warning-soft:#3a2a12;--danger:#f2857c;--danger-soft:#3d1a17;--cblue:#6e9bff;--shadow:0 1px 2px rgba(0,0,0,.4),0 8px 24px rgba(0,0,0,.35);--impress:inset 0 1px 2px rgba(0,0,0,.5)}}
*{box-sizing:border-box}
body{margin:0;background:var(--vellum);color:var(--ink);font:400 15px/23px "Hanken Grotesk","Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.mono{font:400 13px/20px "Red Hat Mono",ui-monospace,Menlo,monospace;font-variant-numeric:tabular-nums}
.label{font-size:12px;line-height:16px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.caption{font-size:13px;line-height:18px;color:var(--muted)}
a{color:var(--jasper)}
:focus-visible{outline:2px solid var(--jasper);outline-offset:2px}
`;

/** The evidence pack's markdown as HTML: headings, lists, tables and paragraphs (everything escaped first). */
export function markdownToHtml(md: string): string {
  const inline = (t: string) => esc(t).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, '<code class="mono">$1</code>');
  const out: string[] = [];
  let list = false;
  let table: string[][] = [];
  const flush = () => {
    if (list) out.push("</ul>"), (list = false);
    if (table.length) {
      const [head, ...rows] = table.filter((r) => !r.every((c) => /^-+$/.test(c)));
      out.push("<table><thead><tr>" + head.map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" + rows.map((r) => "<tr>" + r.map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("") + "</tbody></table>");
      table = [];
    }
  };
  for (const line of md.split("\n")) {
    const t = line.trim();
    if (t.startsWith("|")) {
      if (list) flush();
      table.push(t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      continue;
    }
    if (table.length) flush();
    if (/^#{1,3} /.test(t)) {
      flush();
      const n = t.indexOf(" ");
      out.push(`<h${n}>` + inline(t.slice(n + 1)) + `</h${n}>`);
    } else if (t.startsWith("- ")) {
      if (!list) out.push("<ul>"), (list = true);
      out.push("<li>" + inline(t.slice(2)) + "</li>");
    } else if (t) {
      flush();
      out.push("<p>" + inline(t) + "</p>");
    } else flush();
  }
  flush();
  return out.join("\n");
}

function evidenceHtml(orderId: string, markdown: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Evidence · ${esc(orderId)}</title>${FAVICON_LINK}
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Marcellus&family=Hanken+Grotesk:wght@400;600&family=Red+Hat+Mono:wght@400&display=swap">
<style>${TOKENS}
main{max-width:820px;margin:0 auto;padding:40px 24px 64px}
h1{font:400 30px/36px Marcellus,Georgia,serif;margin:8px 0 8px;text-wrap:balance}
h2{font-size:19px;line-height:26px;font-weight:600;margin:32px 0 8px;padding-top:24px;border-top:1px solid var(--line)}
p{color:var(--muted);max-width:68ch}
ul{padding-left:20px}li{margin:4px 0;word-break:break-word}
table{width:100%;border-collapse:collapse;margin-top:8px;font-size:14px}
th,td{text-align:left;vertical-align:top;padding:8px 12px 8px 0;border-bottom:1px solid var(--line)}
th{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:600}
code{font-size:13px}
</style></head><body><main><div class="label">Evidence pack</div>
${markdownToHtml(markdown)}
</main></body></html>`;
}
