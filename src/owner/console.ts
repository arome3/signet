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
import type { WalletSignIn } from "../core/signin.js";
import { loopbackOnly, mountSignIn, needSession, needSessionAndToken, SIGNIN_SCRIPT, signInHttp } from "./signin-http.js";
import { money, REASON_WORDS } from "./words.js";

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
  tasks?: { id: string; label: string; detail?: string }[];
  runTask?(id: string): Promise<string>;
  /** The order's signed dispute file (with the merchant's receipt proof and clearing record). Default: unsigned, from the ledger alone. */
  disputeFile?(orderId: string): Promise<DisputeFile>;
  /** Where the agent's payment key is held and whether it can sign now (live: key file or ccd-signer). */
  agentKey?(): Promise<AgentKeyState>;
  /** The agent's request-signing seed (its credential holder key), to sign the key directory response. */
  agentKeySeed?(): string | undefined;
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
  done: (answer: { presentation?: unknown; approved?: boolean }) => void;
}

const APPROVAL_TIMEOUT_MS = 10 * 60_000;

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

  constructor(
    private readonly b: OwnerBackend,
    private readonly opts: { signIn?: WalletSignIn } = {},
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

    app.get("/", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.type("html").send(pageHtml(auth ? undefined : this.token, this.b.agentName, this.walletBundle() !== undefined));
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
    app.post("/api/tasks/:id", guard, (req, res) => {
      const t = this.b.tasks?.find((x) => x.id === req.params.id);
      if (!t || !this.b.runTask) return res.status(404).json({ error: "unknown_task" });
      if (this.running) return res.status(409).json({ error: "busy" });
      this.running = t.id;
      this.note(`You asked ${this.b.agentName}: ${t.label}.`);
      this.b
        .runTask(t.id)
        .then((r) => this.note(r, /refused|declined|not /i.test(r) ? "bad" : "ok"))
        .catch((e) => this.note(`${t.label}: failed (${String((e as Error).message ?? e).slice(0, 120)}).`, "bad"))
        .finally(() => (this.running = undefined));
      res.json({ started: true });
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
    let credential: StopState;
    try {
      credential = await this.b.credentialStatus();
    } catch {
      credential = "unverifiable";
    }
    const own = ownerSnapshot(this.b.ledger().all, this.b.mandate, new Date(), this.b.refusalAlert);
    // Orders by the owner's other agents, labelled, newest first with this agent's.
    const others = (this.b.otherAgents?.() ?? []).flatMap((a) => ownerSnapshot(a.ledger.all, a.mandate, new Date()).orders.map((o) => ({ ...o, by: a.label })));
    const snap = others.length ? { ...own, orders: [...own.orders, ...others].sort((a, b) => (a.at < b.at ? 1 : -1)) } : own;
    const explorer = this.b.explorer;
    return {
      ...snap,
      agentName: this.b.agentName,
      network: this.b.network,
      decimals: this.b.decimals,
      credentialState: credential,
      agentKey: this.b.agentKey ? await this.b.agentKey().catch((): AgentKeyState => ({ holder: "ccd-signer", state: "unknown" })) : undefined,
      canStop: Boolean(this.b.stop),
      walletStop: Boolean(this.b.walletTx) && this.walletBundle() !== undefined,
      tasks: (this.b.tasks ?? []).map((t) => ({ ...t, running: this.running === t.id })),
      busy: Boolean(this.running),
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
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          this.note(`Not answered in time: ${this.label(display)}.`, "bad");
          resolve({});
        }
      }, APPROVAL_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { id, kind, ...display, request, at: new Date().toISOString(), done: (a) => (clearTimeout(timer), resolve(a)) });
      this.note(`Waiting for you: ${this.label(display)}.`);
    });
  }

  /** "FreshMart, 22.40 USDR", "refund request to FreshMart, 3.20 USDR", "age check (18+)". */
  private label(d: { title: string; card?: ApprovalCard }): string {
    const c = d.card;
    if (!c) return d.title;
    const amount = c.amount && c.asset ? `, ${money(c.amount, this.b.decimals, c.asset)}` : "";
    if (c.kind === "age") return `age check (${c.reasons[0]?.split(":")[1] ?? "18"}+)`;
    if (c.kind === "refund") return `refund request to ${c.merchant ?? "the merchant"}${amount}`;
    return `${c.merchant ?? "a merchant"}${amount}`;
  }

  private note(text: string, tone?: "ok" | "bad") {
    this.activity.push({ at: new Date().toISOString(), text, tone });
    if (this.activity.length > 50) this.activity.shift();
  }

  /** Listens on loopback by default; any other interface needs wallet sign-in (fail closed). */
  async start(port = 4040, host = "127.0.0.1"): Promise<string> {
    if (!this.opts.signIn && !/^(127\.0\.0\.1|localhost|::1)$/.test(host)) throw new Error(`refusing to serve the owner page on ${host} without wallet sign-in`);
    await new Promise<void>((r) => (this.server = this.app().listen(port, host, () => r())));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  close() {
    for (const p of this.pending.values()) p.done({});
    this.pending.clear();
    this.server?.closeAllConnections();
    this.server?.close();
  }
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

/** `token` set: the local page (per-run token inline). Undefined: the public page, which signs in with the wallet first. */
function pageHtml(token: string | undefined, agentName: string, walletBundle = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signet · ${esc(agentName)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Marcellus&family=Hanken+Grotesk:wght@400;500;600&family=Red+Hat+Mono:wght@400;500&display=swap">
<style>${TOKENS}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 24px;border-bottom:1px solid var(--line)}
.word{font-family:Marcellus,Georgia,serif;font-size:24px;letter-spacing:.04em;color:var(--jasper)}
main{max-width:760px;margin:0 auto;padding:40px 24px 64px}
h1{font:400 30px/36px Marcellus,Georgia,serif;letter-spacing:.01em;margin:8px 0 4px;text-wrap:balance}
h2{font-size:19px;line-height:26px;font-weight:600;margin:0}
section{margin-top:48px}
.lead{font-size:17px;line-height:26px;color:var(--muted);margin:0;max-width:62ch}
.pill{display:inline-flex;align-items:center;gap:4px;padding:2px 12px;border-radius:999px;font-size:13px;font-weight:600;line-height:22px;white-space:nowrap}
.pill svg{width:14px;height:14px}
.ok{background:var(--verified-soft);color:var(--verified)}.hold{background:var(--warning-soft);color:var(--warning)}.bad{background:var(--danger-soft);color:var(--danger)}.jas{background:var(--jasper-soft);color:var(--jasper)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.meter{margin-top:24px}
.track{height:10px;border-radius:999px;background:var(--jasper-soft);overflow:hidden;margin:12px 0 8px}
.fill{height:100%;background:var(--jasper);border-radius:999px;transition:width .2s}
.big{font-size:30px;line-height:36px;font-family:"Red Hat Mono",ui-monospace,monospace;font-weight:500}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px 24px;margin:24px 0 0;padding-top:24px;border-top:1px solid var(--line)}
dt{margin-bottom:2px}dd{margin:0}
.stop{margin-top:32px;padding:24px;border:1px solid var(--line);border-radius:8px;background:var(--raised);display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.stop p{margin:4px 0 0;color:var(--muted);max-width:52ch}
button{font:600 15px/20px inherit;font-family:inherit;padding:10px 18px;border-radius:8px;border:1px solid var(--line-strong);background:transparent;color:var(--ink);cursor:pointer;transition:background .16s,opacity .16s}
button:active{box-shadow:var(--impress)}
button:disabled{opacity:.4;cursor:default}
button.danger{background:var(--danger);border-color:var(--danger);color:var(--vellum)}
button.primary{background:var(--jasper);border-color:var(--jasper);color:var(--on-jasper)}
.card{border:1px solid var(--line);border-radius:8px;background:var(--raised);padding:20px 24px;margin-top:16px}
.card .top{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}
.card .amount{font-family:"Red Hat Mono",ui-monospace,monospace;font-weight:500}
.trust{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.facts{margin:12px 0 0;padding:12px 0 0;border-top:1px solid var(--line);display:grid;gap:4px}
.cblue{color:var(--cblue);border:1px solid var(--cblue);background:transparent}
#msg{min-height:23px;margin-top:12px}
.empty{color:var(--muted);margin-top:16px}
main[data-locked]>:not(.keep){display:none}
.sheet.alert{border-top-color:var(--danger)}
.sheet{margin-top:24px;padding:24px;border:1px solid var(--line);border-top:3px solid var(--brass);border-radius:14px;background:var(--raised);box-shadow:var(--shadow)}
.sheet h2{font-size:19px;margin:6px 0 4px}
.sheet p{margin:4px 0}
.idapp{margin-top:14px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
.idapp img{width:232px;height:232px;border-radius:10px;background:#fff;padding:8px;border:1px solid var(--line)}
.idapp p{max-width:34ch}
code.cmd{display:block;margin-top:10px;padding:10px 12px;border-radius:8px;background:var(--line);overflow-wrap:anywhere;user-select:all}
details{margin:12px 0}
details summary{cursor:pointer;color:var(--muted);font-size:13px}
details p{font:400 13px/20px "Red Hat Mono",ui-monospace,monospace;word-break:break-word;color:var(--muted)}
.tasks{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.feed{list-style:none;padding:0;margin:12px 0 0}
.feed li{padding:8px 0;border-bottom:1px solid var(--line);display:flex;gap:12px}
.feed time{color:var(--muted);font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums}
.feed .ok{color:var(--verified);background:none}.feed .bad{color:var(--danger);background:none}
.seg{display:inline-flex;border:1px solid var(--line-strong);border-radius:8px;overflow:hidden}
.seg button{border:0;border-radius:0;padding:6px 12px;font-size:13px}
.seg button[aria-pressed="true"]{background:var(--jasper);color:var(--on-jasper)}
.nc{background:var(--warning-soft);color:var(--warning)}
@media (max-width:520px){main{padding:24px 16px 48px}.card{padding:16px}.stop{padding:16px}.sheet{padding:16px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body>
<header><span class="word">Signet</span><span class="row"><span class="caption" id="net"></span><span class="caption" id="who"></span><button id="signoutBtn" hidden>Sign out</button></span></header>
<main>
<div class="label keep">Owner</div>
<h1 class="keep" id="title">${esc(agentName)}'s allowance</h1>
<p class="lead keep" id="lead">Loading…</p>
<div class="sheet keep" id="signin" hidden><span class="label">Sign in</span><h2>Sign in with your Concordium wallet</h2>
<p>Only the owner of ${esc(agentName)}'s mandate can open this page. Your wallet signs a one-time message to prove you hold the owner account. It moves no funds.</p>
<div class="row" style="margin-top:16px"><button class="primary" id="signinBtn">Sign in with wallet</button></div><p class="caption" id="signinMsg" role="status" aria-live="polite"></p></div>
<div id="approvals"></div>
<div id="alert" role="alert"></div>

<div class="meter"><div class="row" style="justify-content:space-between"><span class="label">Spent today</span><span id="state"></span></div>
<div class="row" style="align-items:baseline;gap:12px;margin-top:8px"><span class="big" id="spent">–</span><span class="caption" id="of"></span></div>
<div class="track" role="progressbar" aria-label="Spent today against the daily limit" id="bar"><div class="fill" id="fill" style="width:0"></div></div>
<div class="caption" id="remaining"></div></div>

<dl id="limits"></dl>

<div class="stop" id="stopbox"><div><h2 id="stopTitle">Stop</h2><p id="stopText"></p></div>
<div class="row"><button class="danger" id="stopBtn" hidden>Stop</button><button id="cancelBtn" hidden>Cancel</button><button class="primary" id="resumeBtn" hidden>Resume</button></div></div>
<div id="msg" role="status" aria-live="polite"></div>
<div class="sheet" id="keybox" hidden><div class="row" style="justify-content:space-between"><span class="label">Agent key</span><span id="keyState"></span></div><p class="caption" id="keyText"></p></div>

<section id="taskbox" hidden><div class="label">Ask your agent</div><h2 style="margin-top:4px" id="taskTitle">Ask</h2><div class="tasks" id="tasks"></div><p class="caption" id="taskNote"></p></section>
<section id="feedbox" hidden><div class="label">Activity</div><ul class="feed" id="feed"></ul></section>
<section><div class="row" style="justify-content:space-between"><div><div class="label">History</div><h2 style="margin-top:4px">Orders</h2></div>
<div class="seg" role="group" aria-label="Show orders"><button id="fToday" aria-pressed="true">Today</button><button id="fAll" aria-pressed="false">All</button></div></div><div id="orders"></div></section>
<section><p class="caption" id="foot"></p></section>
</main>
${walletBundle ? '<script src="/owner-wallet.js"></script>' : ""}
<script>
let TOKEN = ${JSON.stringify(token ?? null)};
const SIGNIN = ${token === undefined};
${SIGNIN_SCRIPT}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const I = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  ban: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/></svg>',
};
const pill = (cls, icon, word) => '<span class="pill ' + cls + '">' + I[icon] + esc(word) + '</span>';
let S;
const amt = (atomic) => {
  if (atomic === undefined || atomic === "") return "–";
  const d = S.decimals, s = String(atomic).padStart(d + 1, "0");
  const whole = s.slice(0, -d), frac = s.slice(-d).replace(/0+$/, "");
  return whole + (frac ? "." + frac.padEnd(2, "0") : ".00") + " " + S.limits.asset;
};
const REASONS = ${JSON.stringify(REASON_WORDS).replace(/</g, "\\u003c")};
const say = (r) => { const [k, v] = String(r).split(":"); return esc((REASONS[k] || k.replace(/_/g, " ")) + (v ? " (" + v + ")" : "")); };
const short = (h) => h ? h.slice(0, 10) + "…" + h.slice(-4) : "";
const link = (tx, word) => tx ? (S.links[tx] ? '<a href="' + esc(S.links[tx]) + '" target="_blank" rel="noopener">' + esc(word) + ' <span class="mono">' + short(tx) + '</span></a>' : '<span class="mono">' + esc(word) + ' ' + short(tx) + '</span>') : "";
const STATUS = {
  paid: () => pill("ok", "check", "Paid"), refunded: () => pill("jas", "undo", "Refunded"), refused: () => pill("bad", "x", "Refused"),
  declined: () => pill("bad", "x", "Declined"), waiting: () => pill("hold", "clock", "Waiting"),
  not_completed: () => pill("nc", "clock", "Not completed"),
};
let filter = "today";
const isToday = (iso) => new Date(iso).toDateString() === new Date().toDateString();
let shownApprovals = null;
function renderApprovals() {
  const ids = S.approvals.map((a) => a.id).join(",");
  if (ids === shownApprovals) return; // keep a card steady while its wallet flow runs
  shownApprovals = ids;
  setHTML("approvals", S.approvals.map((a) => {
    const c = a.card || { kind: "payment", summary: a.text, reasons: [] };
    const who = esc(c.merchant || "A merchant");
    const head = c.kind === "refund" ? "Ask " + who + " for " + amt(c.amount) + " back" : c.kind === "age" ? esc(a.title) : who + " wants " + amt(c.amount);
    const kind = c.kind === "refund" ? "Refund request" : c.kind === "age" ? "Age check" : "Payment over your limits";
    const why = c.kind === "age" ? "" : '<p class="caption">' + (c.kind === "refund" ? "Because " : "Because it is ") + c.reasons.map(say).join(", ") + ".</p>";
    const btn = a.kind === "wallet" ? "Approve in Concordium wallet" : "Approve";
    return '<div class="sheet" data-id="' + esc(a.id) + '"><div class="label">Waiting for you · ' + esc(kind) + '</div><h2>' + head + '</h2><p>' + esc(c.summary) + '</p>' + why +
      '<details><summary>Exact text you approve</summary><p>' + esc(a.text) + '</p></details>' +
      '<div class="row"><button class="primary" data-approve="' + esc(a.id) + '">' + btn + '</button>' + (a.kind === "wallet" && window.signetWallet && window.signetWallet.idApp ? '<button data-idapp="' + esc(a.id) + '">Approve with Concordium ID app</button>' : "") + '<button data-decline="' + esc(a.id) + '">Decline</button></div>' +
      '<div class="idapp" data-qr="' + esc(a.id) + '" hidden></div>' +
      (a.kind === "wallet" && window.signetWallet && window.signetWallet.idApp ? '<p class="caption">The ID app proves you are a verified person, not yet that you hold the owner account, so payments still need your Concordium wallet.</p>' : "") +
      '<p class="caption" data-status="' + esc(a.id) + '">' + (a.kind === "wallet" ? "Your wallet proves this from your verified identity with zero knowledge. Nothing about you is revealed." : "Offline demo: the mock wallet makes the proof when you approve.") + '</p></div>';
  }).join(""));
}

const html = {};
function setHTML(id, h) { if (html[id] !== h) { html[id] = h; $(id).innerHTML = h; } }
function render() {
  const L = S.limits, stopped = S.credentialState === "revoked";
  $("net").textContent = S.network;
  $("lead").textContent = S.agentName + " can spend up to " + amt(L.perPayment) + " per payment and " + amt(L.daily) + " a day without asking you. Anything more comes to your wallet first.";
  const state = { active: pill("ok", "check", "Active"), revoked: pill("bad", "ban", "Stopped"), none: pill("hold", "clock", "No Stop switch"), unverifiable: pill("bad", "x", "Could not check"), expired: pill("bad", "x", "Expired"), not_activated: pill("hold", "clock", "Not active yet") }[S.credentialState];
  setHTML("state", state);
  $("spent").textContent = amt(S.today.spent);
  $("of").textContent = "of " + amt(L.daily) + " today" + (BigInt(S.today.refunded) > 0n ? " · " + amt(S.today.refunded) + " refunded" : "");
  const pct = Math.min(100, Number((BigInt(S.today.spent) - BigInt(S.today.refunded)) * 100n / (BigInt(L.daily) || 1n)));
  $("fill").style.width = Math.max(0, pct) + "%";
  $("bar").setAttribute("aria-valuenow", String(pct));
  const over = BigInt(S.today.spent) - BigInt(S.today.refunded) > BigInt(L.daily);
  $("remaining").textContent = over ? "Over the daily limit, with your approval. Nothing more without asking you today." : amt(S.today.remaining) + " left today" + (S.today.reserved ? " (" + amt(S.today.reserved) + " set aside for sub-agents)" : "");
  const dl = [
    ["Per payment", amt(L.perPayment)], ["Per day", amt(L.daily)], ["Never more than", amt(L.hard)], ...(L.perHour ? [["Payments per hour", "up to " + L.perHour + " without asking you"]] : []),
    ...(L.splitWindowMinutes ? [["Split purchases", "added up over " + L.splitWindowMinutes + " minutes"]] : []),
    ...(L.approvals ? L.approvals.tiers.map((t) => ["Over " + amt(t.above), t.required + " of " + L.approvals.approvers + " directors approve"]) : []),
    ["Never buys", L.blocked.join(", ") || "nothing blocked"], ["Asks you first for", L.askFirst.join(", ") || "nothing extra"],
    ["Pays", L.verifiedBusinessesOnly ? "verified businesses only" : "verified merchants"], ["Until", new Date(L.validUntil).toUTCString().slice(5, 16)],
  ];
  setHTML("limits", dl.map(([k, v]) => '<div><dt class="label">' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join(""));

  // Human oversight (EU AI Act Art. 26(5)): a run of refusals is a reason to suspend; the page says so and points to Stop.
  const A = S.alert;
  setHTML("alert", A && S.credentialState !== "revoked"
    ? '<div class="sheet alert"><div class="label">Check on ' + esc(S.agentName) + '</div><h2>' + A.refused + ' of ' + A.attempts + ' purchase' + (A.attempts === 1 ? "" : "s") + ' refused in the last ' + (A.windowMinutes >= 60 && A.windowMinutes % 60 === 0 ? (A.windowMinutes === 60 ? "hour" : A.windowMinutes / 60 + " hours") : A.windowMinutes + " minutes") + '</h2>' +
      '<p>Mostly ' + A.reasons.map((r) => say(r.reason) + (r.count > 1 ? " (" + r.count + "×)" : "")).join(", ") + '. Merchants refused each one, so no money moved. But this many refusals can mean ' + esc(S.agentName) + ' is being steered by a hidden instruction, a copycat shop or a fake price, or that its setup is wrong.</p>' +
      '<p class="caption">You can stop it everywhere now and resume later. The EU AI Act asks whoever deploys an AI system to suspend it when they have reason to think it is a risk (Art. 26(5)).</p>' +
      ((S.canStop || S.walletStop) && S.credentialState !== "none" ? '<div class="row"><button class="danger" id="alertStop">Review and stop ' + esc(S.agentName) + '</button></div>' : S.credentialState === "none" ? '<p class="caption">This mandate has no Stop switch. Sign a new one with a credential registry to be able to stop it from here.</p>' : "") + '</div>'
    : "");
  if ($("alertStop")) $("alertStop").onclick = () => { $("stopbox").scrollIntoView({ behavior: "smooth", block: "center" }); if (!confirming) $("stopBtn").click(); };

  if (S.credentialState === "none") {
    $("stopTitle").textContent = "No Stop switch";
    $("stopText").textContent = "This mandate was signed without a credential on chain, so it cannot be stopped from here. Sign a new mandate with a credential registry to add one.";
  } else if (stopped) {
    $("stopTitle").textContent = "Stopped everywhere";
    $("stopText").textContent = "Every merchant reads this on Concordium before settling and refuses your agent. Resume when you are ready.";
  } else {
    $("stopTitle").textContent = "Stop " + S.agentName + " everywhere";
    $("stopText").textContent = "Revokes the mandate on Concordium. Every merchant refuses the agent from the next block, wherever it shops.";
  }
  $("stopBtn").textContent = confirming ? "Confirm: stop " + S.agentName : "Stop " + S.agentName;
  const canAct = S.canStop || S.walletStop;
  $("stopBtn").hidden = !canAct || stopped || S.credentialState === "none";
  $("cancelBtn").hidden = !confirming;
  $("resumeBtn").hidden = !canAct || !stopped;
  const K = S.agentKey;
  $("keybox").hidden = !K;
  if (K) {
    $("keybox").className = K.holder !== "file" && K.state === "locked" ? "sheet alert" : "sheet";
    setHTML("keyState", K.holder === "file" ? pill("hold", "clock", "Key file") : { unlocked: pill("ok", "check", "Unlocked"), locked: pill("bad", "x", "Locked"), unknown: pill("hold", "clock", "Could not check") }[K.state]);
    setHTML("keyText", K.holder === "file"
      ? "Held in a key file on this machine. Fine for a small testnet balance; for real money, move it into Concordium's ccd-signer (npm run signer:setup)."
      : K.state === "locked"
        ? esc(S.agentName) + " cannot pay until a person unlocks its key. Run this in a terminal on the machine where " + esc(S.agentName) + " runs; the password goes to the signer, not to this page." + '<code class="cmd">' + esc(K.unlockCommand || "ccd-config-manager service signer unlock --instance <id>") + "</code>"
        : "Held in Concordium's ccd-signer, unlocked by a person. The signer decodes every payment before signing it; Signet keeps only the address.");
  }
  renderApprovals();
  $("taskbox").hidden = !S.tasks.length;
  $("taskTitle").textContent = "Ask " + S.agentName;
  setHTML("tasks", S.tasks.map((t) => '<button data-task="' + esc(t.id) + '"' + (S.busy ? " disabled" : "") + ' title="' + esc(t.detail || "") + '">' + esc(t.label) + '</button>').join(""));
  $("taskNote").textContent = S.busy ? S.agentName + " is working on it…" : "Each task runs the full Signet flow: merchant checks, your limits, your approval when needed, payment, receipt.";
  $("feedbox").hidden = !S.activity.length;
  setHTML("feed", S.activity.map((a) => '<li><time>' + esc(new Date(a.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })) + '</time><span class="' + (a.tone || "") + '">' + esc(a.text) + '</span></li>').join(""));

  const standalone = S.standalone.map((r) => [r.at, '<div class="card"><div class="top"><div><h2>Refused before shopping</h2><div class="caption">' + esc(new Date(r.at).toLocaleString()) + '</div></div>' + pill("bad", "x", "Refused") + '</div><div class="facts"><span>Because ' + r.reasons.map(say).join(", ") + '.</span></div></div>']);
  const orders = S.orders.map((o) => {
    const m = o.merchant, name = m.brand || "Unlisted merchant";
    const trust = [
      m.verified ? pill("ok", "check", "Badge verified") : m.badge ? pill("bad", "x", "Badge not verified") : "",
      m.business ? pill("ok", "check", "Business identity") : "",
      m.legalName ? pill("ok", "check", "Company: " + m.legalName + (m.legalCountry ? " (" + m.legalCountry + ")" : "")) : "",
      m.domain ? '<span class="pill jas">' + esc(m.domain) + '</span>' : "",
      o.bond ? (o.bond.ok ? pill("ok", "check", "Refund bonded on chain") : o.bond.ok === false ? pill("bad", "x", "Refund bond missing") : pill("hold", "clock", "Refund bond promised")) : "",
      o.delegated ? '<span class="pill jas">Bought by a sub-agent, ' + o.delegated + ' link' + (o.delegated === 1 ? "" : "s") + ' down</span>' : "",
      o.by ? '<span class="pill jas">Bought by ' + esc(o.by) + '</span>' : "",
      m.track ? pill(m.track.arbiterForBuyer ? "hold" : "ok", m.track.arbiterForBuyer ? "clock" : "check", "Track record: " + m.track.ordersPaid + " orders, " + m.track.complaints + " complaint" + (m.track.complaints === 1 ? "" : "s") + ", " + m.track.arbiterForBuyer + " lost to the arbiter" + (m.track.witnessed ? " (witnessed)" : "")) : "",
    ].join("");
    const facts = [];
    if (o.approval) facts.push(o.approval.approved === undefined ? "Waiting for your approval (" + o.approval.reasons.map(say).join(", ") + ")." : (o.approval.approved ? "You approved it" : "Not approved") + (o.approval.method ? (/wallet/.test(o.approval.method) ? " in your Concordium wallet" : " (" + esc(o.approval.method) + ")") : "") + " because it was " + o.approval.reasons.map(say).join(", ") + "." + (o.approval.approvers ? " " + o.approval.approvers + " directors approved." : ""));
    if (o.bond && o.bond.ok === false) facts.push("The merchant promised a refund bond, but it does not check out: " + o.bond.issues.map(say).join(", ") + ".");
    if (o.reasons.length && (o.status === "refused" || o.status === "declined")) facts.push("Refused: " + o.reasons.map(say).join(", ") + ".");
    if (o.hold) facts.push(o.hold.captured === undefined
      ? (o.hold.refused ? "Paid on delivery, but the hold did not check out: " + o.hold.refused.map(say).join(", ") + ". Nothing was captured." : "Paid on delivery: " + amt(o.hold.held) + " held in a lock only the merchant can be paid from. Captured when the signed delivery note arrives.")
      : o.hold.metered ? "Paid per use: " + amt(o.hold.captured) + " for what was used, " + amt(o.hold.released || "0") + " back to you." + (o.hold.captureTx ? " " + link(o.hold.captureTx, "Capture") : "")
      : "Paid on delivery: " + amt(o.hold.captured) + " captured for what arrived" + (o.hold.failed && o.hold.failed.length ? " (" + o.hold.failed.map((f) => { const [k, sku, n] = f.split(":"); return k === "missing" ? esc(n + " × " + sku + " missing") : esc(f); }).join(", ") + ")" : "") + (o.hold.released && o.hold.released !== "0" ? ", " + amt(o.hold.released) + " back to you" : "") + "." + (o.hold.captureTx ? " " + link(o.hold.captureTx, "Capture") : ""));
    if (o.negotiatedFrom && o.total) facts.push("Negotiated by " + esc(S.agentName) + ": " + amt(o.negotiatedFrom) + " asked, " + amt(o.total) + " agreed.");
    if (o.paymentTx) facts.push(link(o.paymentTx, o.hold ? "Hold" : "Payment"));
    if (o.refund) facts.push((o.refund.failed?.length ? "Short delivery: " + o.refund.failed.map((f) => { const [k, sku, n] = f.split(":"); return k === "missing" ? esc(n + " × " + sku + " missing") : esc(f); }).join(", ") + ". " : "") + (o.refund.tx ? amt(o.refund.amount) + " refunded · " + link(o.refund.tx, "Refund") : "Refund of " + amt(o.refund.amount) + " requested."));
    facts.push('<a href="/evidence/' + encodeURIComponent(o.orderId) + '" target="_blank" rel="noopener">Evidence pack</a> <span class="caption">EU AI Act Art. 12, 14, 26</span> · <a href="/dispute/' + encodeURIComponent(o.orderId) + '" download>Dispute file</a> <span class="caption">signed JSON, for an issuer or arbiter</span>' + (S.trustLinks && S.trustLinks[o.orderId] ? ' · <a href="' + esc(S.trustLinks[o.orderId]) + '" target="_blank" rel="noopener">Trust card</a> <span class="caption">anyone can check it against the chain</span>' : ""));
    return [o.at, '<div class="card"><div class="top"><div><h2>' + esc(name) + ' <span class="amount">' + amt(o.total) + '</span></h2><div class="caption">' + esc(new Date(o.at).toLocaleString()) + (o.categories.length ? " · " + esc(o.categories.join(", ")) : "") + '</div></div>' + (STATUS[o.status] || STATUS.waiting)() + '</div>' + (trust ? '<div class="trust">' + trust + '</div>' : "") + '<div class="facts">' + facts.map((f) => "<span>" + f + "</span>").join("") + '</div></div>'];
  });
  const all = standalone.concat(orders).filter((x) => filter === "all" || isToday(x[0])).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map((x) => x[1]);
  setHTML("orders", all.length ? all.join("") : '<p class="empty">' + (filter === "today" ? "No orders today." : "No orders yet.") + '</p>');
  setHTML("foot", "Read from your agent's own log: " + S.ledger.entries + " entries, head <span class=\\"mono\\">" + short(S.ledger.head || "") + "</span>. Mandate <span class=\\"mono\\">" + short(S.mandateHash) + "</span>. No personal data is shown or stored here.");
}

let confirming = false;
async function load() {
  try {
    const r = await fetch("/api/state");
    if (r.status === 401) return locked();
    S = await r.json(); render();
  } catch (e) { $("msg").textContent = "Could not load: " + e.message; }
}
// Public page: nothing private is shown until the owner signs in with their wallet.
let timer;
function locked() {
  TOKEN = null; S = undefined; clearInterval(timer); timer = undefined;
  document.querySelector("main").dataset.locked = "1";
  $("signin").hidden = false; $("signoutBtn").hidden = true; $("who").textContent = "";
  $("lead").textContent = "Sign in to see the allowance, approvals and orders.";
}
function signedIn(j) {
  TOKEN = j.csrf;
  delete document.querySelector("main").dataset.locked;
  $("signin").hidden = true; $("signoutBtn").hidden = false; $("signinMsg").textContent = "";
  $("who").textContent = "Signed in as " + j.account.slice(0, 6) + "…" + j.account.slice(-4);
}
async function boot() {
  if (SIGNIN) {
    const r = await fetch("/api/session").catch(() => undefined);
    if (!r || !r.ok) return locked();
    signedIn(await r.json());
  }
  await load();
  if (!timer) timer = setInterval(() => { if (!confirming && TOKEN !== null) load(); }, 2000);
}
$("signinBtn").onclick = async () => {
  $("signinBtn").disabled = true; $("signinMsg").style.color = ""; $("signinMsg").textContent = "Approve the sign-in in your wallet…";
  try { signedIn(await signInWithWallet("the owner of this agent")); await boot(); }
  catch (e) { $("signinMsg").textContent = String((e && e.message) || e); $("signinMsg").style.color = "var(--danger)"; }
  $("signinBtn").disabled = false;
};
$("signoutBtn").onclick = async () => { await fetch("/api/signout", { method: "POST" }).catch(() => {}); locked(); };
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "x-signet-owner": TOKEN, "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const lockAll = (v) => ["stopBtn", "resumeBtn", "cancelBtn"].forEach((id) => ($(id).disabled = v));
$("stopBtn").onclick = async () => {
  if (!confirming) { confirming = true; $("stopBtn").hidden = false; $("stopBtn").textContent = "Confirm: stop " + S.agentName; $("cancelBtn").hidden = false; $("msg").textContent = S.walletStop ? "Press again, then sign in your wallet. Every merchant refuses the agent from the next block." : "Press again to stop. This sends a transaction from your account."; return; }
  lockAll(true); $("msg").textContent = S.walletStop ? "Sign Stop in your wallet…" : "Revoking on Concordium…";
  try { const j = await act("stop"); $("msg").innerHTML = "Stopped. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not stopped: " + e.message; }
  confirming = false; lockAll(false); await load();
};
// Stop and Resume: signed in the owner's wallet when the page can (the server only plans and dry-runs),
// otherwise by the server with an owner key (offline demo, or a key file on this machine).
async function act(kind) {
  if (!S.walletStop || !window.signetWallet) return post("/api/" + kind);
  const plan = await post("/api/wallet-tx/" + kind + "/plan");
  const tx = await window.signetWallet.sendPlanned(plan);
  $("msg").textContent = "Sent from your wallet. Waiting for Concordium to finalize…";
  return post("/api/wallet-tx/" + kind + "/settle", { tx });
}
$("cancelBtn").onclick = () => { confirming = false; $("msg").textContent = ""; render(); };
$("resumeBtn").onclick = async () => {
  lockAll(true); $("msg").textContent = S.walletStop ? "Sign Resume in your wallet…" : "Restoring on Concordium…";
  try { const j = await act("resume"); $("msg").innerHTML = "Resumed. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not resumed: " + e.message; }
  lockAll(false); await load();
};
function provider(timeout = 4000) {
  return new Promise((resolve, reject) => {
    if (window.concordium) return resolve(window.concordium);
    const t = setTimeout(() => (window.concordium ? resolve(window.concordium) : reject(new Error("Concordium wallet not found in this browser"))), timeout);
    window.addEventListener("concordium#initialized", () => { clearTimeout(t); resolve(window.concordium); }, { once: true });
  });
}
document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("button");
  if (!el) return;
  if (el.dataset.task) {
    el.disabled = true;
    try { await post("/api/tasks/" + encodeURIComponent(el.dataset.task)); } catch (e) { $("msg").textContent = e.message; }
    return load();
  }
  const id = el.dataset.approve || el.dataset.decline || el.dataset.idapp;
  if (!id) return;
  const a = S.approvals.find((x) => x.id === id);
  const st = document.querySelector('[data-status="' + id + '"]');
  const sheet = document.querySelector('.sheet[data-id="' + id + '"]');
  const lock = () => sheet && sheet.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    if (el.dataset.decline) { lock(); await post("/api/approvals/" + id, { approved: false }); }
    else if (el.dataset.idapp && a && a.kind === "wallet") {
      const box = document.querySelector('[data-qr="' + id + '"]');
      el.disabled = true;
      st.textContent = "Starting a secure link to the ID app…";
      const network = /mainnet/i.test(S.network) ? "mainnet" : /testnet/i.test(S.network) ? "testnet" : S.network;
      const vp = await window.signetWallet.presentWithIdApp(a.request, {
        network, title: a.title,
        show: (link, qr) => {
          box.innerHTML = '<img alt="QR code: scan with the Concordium ID app" src="' + qr + '"><p>Scan with the <b>Concordium ID</b> app, then approve there. On this phone? <a href="' + esc(link) + '">Open the ID app</a>.</p>';
          box.hidden = false;
          st.textContent = "Waiting for the ID app…";
        },
        connected: () => { box.hidden = true; st.textContent = "Connected. Approve the request in the ID app…"; },
      });
      lock(); st.textContent = "Proof made. Sending it to your agent…";
      await post("/api/approvals/" + id, { presentation: vp });
    }
    else if (a && a.kind === "wallet") {
      st.textContent = "Connect this page in your wallet if asked, then approve…";
      const w = await provider();
      await w.requestAccounts(); // the wallet answers proof requests only from connected sites
      const vp = await w.requestVerifiablePresentationV1(a.request);
      lock(); st.textContent = "Proof made. Sending it to your agent…";
      await post("/api/approvals/" + id, { presentation: typeof vp.toJSON === "function" ? vp.toJSON() : vp });
    } else { lock(); await post("/api/approvals/" + id, { approved: true }); }
    shownApprovals = null; await load();
  } catch (e) { if (st) { st.textContent = String((e && e.message) || e); st.style.color = "var(--danger)"; } }
});
$("fToday").onclick = () => { filter = "today"; $("fToday").setAttribute("aria-pressed", "true"); $("fAll").setAttribute("aria-pressed", "false"); render(); };
$("fAll").onclick = () => { filter = "all"; $("fAll").setAttribute("aria-pressed", "true"); $("fToday").setAttribute("aria-pressed", "false"); render(); };
boot();
</script></body></html>`;
}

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
<title>Evidence · ${esc(orderId)}</title>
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
