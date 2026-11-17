import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomHex } from "../core/canonical.js";
import { buildEvidencePack, evidenceMarkdown } from "../core/evidence.js";
import type { AuditLedger } from "../core/ledger.js";
import type { SignedMandate } from "../core/mandate.js";
import { ownerSnapshot } from "./snapshot.js";

export type StopState = "active" | "revoked" | "expired" | "not_activated" | "none" | "unverifiable";

/** What the owner page needs from its surroundings: the mock chain offline, Concordium testnet live. */
export interface OwnerBackend {
  agentName: string;
  network: string;
  decimals: number;
  mandate: SignedMandate;
  /** The agent's ledger, read fresh on every call (a live run may be appending from another process). */
  ledger(): AuditLedger;
  explorer?: (tx: string) => string;
  /** The mandate credential's status, read from chain. */
  credentialStatus(): Promise<StopState>;
  /** Stop: revoke the mandate credential. Resume: restore it. Return the transaction hash, if any. */
  stop?(): Promise<string | undefined>;
  resume?(): Promise<string | undefined>;
  /** Offline demo only: ask the agent for a small purchase, to show what Stop does. */
  demoPurchase?(): Promise<string>;
}

/**
 * The owner page: the allowance, the Stop switch, and every order with its merchant, approval, payment,
 * refund and evidence pack. Loopback only. State-changing calls need a per-run token sent in a header, so
 * another website open in the same browser cannot press Stop (or Resume) through a cross-site request.
 */
export class OwnerConsole {
  private server?: Server;
  private readonly token = randomHex(16);
  private busy = false;

  constructor(private readonly b: OwnerBackend) {}

  app() {
    const app = express();
    app.disable("x-powered-by");
    app.use((_req, res, next) => {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:",
      );
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "no-referrer");
      next();
    });
    const guard = (req: express.Request, res: express.Response, next: express.NextFunction) =>
      req.get("x-signet-owner") === this.token ? next() : res.status(403).json({ error: "missing_owner_token" });

    app.get("/", (_req, res) => res.type("html").send(pageHtml(this.token, this.b.agentName)));
    app.get("/api/state", async (_req, res) => res.json(await this.state()));
    app.post("/api/stop", guard, (_req, res) => this.act(res, this.b.stop));
    app.post("/api/resume", guard, (_req, res) => this.act(res, this.b.resume));
    app.post("/api/demo/purchase", guard, async (_req, res) => {
      if (!this.b.demoPurchase) return res.status(404).json({ error: "not_available" });
      res.json({ result: await this.b.demoPurchase() });
    });
    app.get("/evidence/:orderId", (req, res) => {
      const ledger = this.b.ledger();
      if (!ledger.all.some((e) => e.orderId === req.params.orderId)) return res.status(404).type("text/plain").send("No such order.");
      const md = evidenceMarkdown(buildEvidencePack(ledger, req.params.orderId, { mandate: this.b.mandate }), this.b.decimals);
      res.type("html").send(evidenceHtml(req.params.orderId, md));
    });
    return app;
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
    const snap = ownerSnapshot(this.b.ledger().all, this.b.mandate);
    const explorer = this.b.explorer;
    return {
      ...snap,
      agentName: this.b.agentName,
      network: this.b.network,
      decimals: this.b.decimals,
      credentialState: credential,
      canStop: Boolean(this.b.stop),
      canDemo: Boolean(this.b.demoPurchase),
      links: explorer
        ? Object.fromEntries(snap.orders.flatMap((o) => [o.paymentTx && [o.paymentTx, explorer(o.paymentTx)], o.refund?.tx && [o.refund.tx, explorer(o.refund.tx)]].filter(Boolean) as [string, string][]))
        : {},
    };
  }

  async start(port = 4040): Promise<string> {
    await new Promise<void>((r) => (this.server = this.app().listen(port, "127.0.0.1", () => r())));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  close() {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Signet design system tokens (light and dark), from the design system's tokens.json. */
const TOKENS = `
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

function pageHtml(token: string, agentName: string): string {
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
@media (max-width:520px){main{padding:24px 16px 48px}.card{padding:16px}.stop{padding:16px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body>
<header><span class="word">Signet</span><span class="caption" id="net"></span></header>
<main>
<div class="label">Owner</div>
<h1 id="title">${esc(agentName)}'s allowance</h1>
<p class="lead" id="lead">Loading…</p>

<div class="meter"><div class="row" style="justify-content:space-between"><span class="label">Spent today</span><span id="state"></span></div>
<div class="row" style="align-items:baseline;gap:12px;margin-top:8px"><span class="big" id="spent">–</span><span class="caption" id="of"></span></div>
<div class="track" role="progressbar" aria-label="Spent today against the daily limit" id="bar"><div class="fill" id="fill" style="width:0"></div></div>
<div class="caption" id="remaining"></div></div>

<dl id="limits"></dl>

<div class="stop" id="stopbox"><div><h2 id="stopTitle">Stop</h2><p id="stopText"></p></div>
<div class="row"><button class="danger" id="stopBtn" hidden>Stop</button><button id="cancelBtn" hidden>Cancel</button><button class="primary" id="resumeBtn" hidden>Resume</button></div></div>
<div id="msg" role="status" aria-live="polite"></div>
<div class="row" id="demoRow" hidden><button id="demoBtn">Ask the agent to buy bread</button><span class="caption">Offline demo: shows what a merchant does with the agent right now.</span></div>

<section><div class="label">Activity</div><h2 style="margin-top:4px">Orders</h2><div id="orders"></div></section>
<section><p class="caption" id="foot"></p></section>
</main>
<script>
const TOKEN = ${JSON.stringify(token)};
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
const REASONS = {
  per_payment_limit_exceeded: "over the per-payment limit", daily_limit_exceeded: "over the daily limit", hard_limit_exceeded: "over the hard cap",
  category_blocked: "a blocked category", category_needs_consent: "a category you asked to approve", category_not_preapproved: "a category not pre-approved",
  credential_revoked: "you pressed Stop", delivery_shortfall: "the delivery was short", merchant_not_verified: "the merchant is not verified",
  merchant_not_business: "the merchant is not a verified business", card_hash_mismatch: "its Agent Card does not match its badge",
  merchant_not_listed: "it is not in the signed merchant directory", offer_signed_artifact_missing: "its offer was not signed", price_mismatch: "the price differs from its listing",
  log_unwitnessed: "its log is not witnessed", log_split_view: "it showed two different histories", mandate_expired: "the mandate has expired", asset_not_allowed: "a currency the mandate does not allow",
};
const say = (r) => { const [k, v] = String(r).split(":"); return esc((REASONS[k] || k.replace(/_/g, " ")) + (v ? " (" + v + ")" : "")); };
const short = (h) => h ? h.slice(0, 10) + "…" + h.slice(-4) : "";
const link = (tx, word) => tx ? (S.links[tx] ? '<a href="' + esc(S.links[tx]) + '" target="_blank" rel="noopener">' + esc(word) + ' <span class="mono">' + short(tx) + '</span></a>' : '<span class="mono">' + esc(word) + ' ' + short(tx) + '</span>') : "";
const STATUS = {
  paid: () => pill("ok", "check", "Paid"), refunded: () => pill("jas", "undo", "Refunded"), refused: () => pill("bad", "x", "Refused"),
  declined: () => pill("bad", "x", "Declined"), waiting: () => pill("hold", "clock", "Waiting"),
};

function render() {
  const L = S.limits, stopped = S.credentialState === "revoked";
  $("net").textContent = S.network;
  $("lead").textContent = S.agentName + " can spend up to " + amt(L.perPayment) + " per payment and " + amt(L.daily) + " a day without asking you. Anything more comes to your wallet first.";
  const state = { active: pill("ok", "check", "Active"), revoked: pill("bad", "ban", "Stopped"), none: pill("hold", "clock", "No Stop switch"), unverifiable: pill("bad", "x", "Could not check"), expired: pill("bad", "x", "Expired"), not_activated: pill("hold", "clock", "Not active yet") }[S.credentialState];
  $("state").innerHTML = state;
  $("spent").textContent = amt(S.today.spent);
  $("of").textContent = "of " + amt(L.daily) + " today" + (BigInt(S.today.refunded) > 0n ? " · " + amt(S.today.refunded) + " refunded" : "");
  const pct = Math.min(100, Number((BigInt(S.today.spent) - BigInt(S.today.refunded)) * 100n / (BigInt(L.daily) || 1n)));
  $("fill").style.width = Math.max(0, pct) + "%";
  $("bar").setAttribute("aria-valuenow", String(pct));
  const over = BigInt(S.today.spent) - BigInt(S.today.refunded) > BigInt(L.daily);
  $("remaining").textContent = over ? "Over the daily limit, with your approval. Nothing more without asking you today." : amt(S.today.remaining) + " left today";
  const dl = [
    ["Per payment", amt(L.perPayment)], ["Per day", amt(L.daily)], ["Never more than", amt(L.hard)],
    ["Never buys", L.blocked.join(", ") || "nothing blocked"], ["Asks you first for", L.askFirst.join(", ") || "nothing extra"],
    ["Pays", L.verifiedBusinessesOnly ? "verified businesses only" : "verified merchants"], ["Until", new Date(L.validUntil).toUTCString().slice(5, 16)],
  ];
  $("limits").innerHTML = dl.map(([k, v]) => '<div><dt class="label">' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join("");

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
  $("stopBtn").hidden = !S.canStop || stopped || S.credentialState === "none";
  $("cancelBtn").hidden = !confirming;
  $("resumeBtn").hidden = !S.canStop || !stopped;
  $("demoRow").hidden = !S.canDemo;

  const standalone = S.standalone.map((r) => [r.at, '<div class="card"><div class="top"><div><h2>Refused before shopping</h2><div class="caption">' + esc(new Date(r.at).toLocaleString()) + '</div></div>' + pill("bad", "x", "Refused") + '</div><div class="facts"><span>Because ' + r.reasons.map(say).join(", ") + '.</span></div></div>']);
  const orders = S.orders.map((o) => {
    const m = o.merchant, name = m.brand || "Unlisted merchant";
    const trust = [
      m.verified ? pill("ok", "check", "Badge verified") : m.badge ? pill("bad", "x", "Badge not verified") : "",
      m.business ? pill("ok", "check", "Business identity") : "",
      m.legalName ? pill("ok", "check", "Company: " + m.legalName + (m.legalCountry ? " (" + m.legalCountry + ")" : "")) : "",
      m.domain ? '<span class="pill jas">' + esc(m.domain) + '</span>' : "",
    ].join("");
    const facts = [];
    if (o.approval) facts.push(o.approval.approved === undefined ? "Waiting for your approval (" + o.approval.reasons.map(say).join(", ") + ")." : (o.approval.approved ? "You approved it" : "Not approved") + (o.approval.method ? (/wallet/.test(o.approval.method) ? " in your Concordium wallet" : " (" + esc(o.approval.method) + ")") : "") + " because it was " + o.approval.reasons.map(say).join(", ") + ".");
    if (o.reasons.length && (o.status === "refused" || o.status === "declined")) facts.push("Refused: " + o.reasons.map(say).join(", ") + ".");
    if (o.paymentTx) facts.push(link(o.paymentTx, "Payment"));
    if (o.refund) facts.push((o.refund.failed?.length ? "Short delivery: " + o.refund.failed.map((f) => { const [k, sku, n] = f.split(":"); return k === "missing" ? esc(n + " × " + sku + " missing") : esc(f); }).join(", ") + ". " : "") + (o.refund.tx ? amt(o.refund.amount) + " refunded · " + link(o.refund.tx, "Refund") : "Refund of " + amt(o.refund.amount) + " requested."));
    facts.push('<a href="/evidence/' + encodeURIComponent(o.orderId) + '" target="_blank" rel="noopener">Evidence pack</a> <span class="caption">EU AI Act Art. 12, 14, 26</span>');
    return [o.at, '<div class="card"><div class="top"><div><h2>' + esc(name) + ' <span class="amount">' + amt(o.total) + '</span></h2><div class="caption">' + esc(new Date(o.at).toLocaleString()) + (o.categories.length ? " · " + esc(o.categories.join(", ")) : "") + '</div></div>' + (STATUS[o.status] || STATUS.waiting)() + '</div>' + (trust ? '<div class="trust">' + trust + '</div>' : "") + '<div class="facts">' + facts.map((f) => "<span>" + f + "</span>").join("") + '</div></div>'];
  });
  const all = standalone.concat(orders).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map((x) => x[1]);
  $("orders").innerHTML = all.length ? all.join("") : '<p class="empty">No orders yet.</p>';
  $("foot").innerHTML = "Read from your agent's own log: " + S.ledger.entries + " entries, head <span class=\\"mono\\">" + short(S.ledger.head || "") + "</span>. Mandate <span class=\\"mono\\">" + short(S.mandateHash) + "</span>. No personal data is shown or stored here.";
}

let confirming = false;
async function load() { try { S = await (await fetch("/api/state")).json(); render(); } catch (e) { $("msg").textContent = "Could not load: " + e.message; } }
async function post(path) {
  const r = await fetch(path, { method: "POST", headers: { "x-signet-owner": TOKEN } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const lockAll = (v) => ["stopBtn", "resumeBtn", "cancelBtn", "demoBtn"].forEach((id) => ($(id).disabled = v));
$("stopBtn").onclick = async () => {
  if (!confirming) { confirming = true; $("stopBtn").hidden = false; $("stopBtn").textContent = "Confirm: stop " + S.agentName; $("cancelBtn").hidden = false; $("msg").textContent = "Press again to stop. This sends a transaction from your account."; return; }
  lockAll(true); $("msg").textContent = "Revoking on Concordium…";
  try { const j = await post("/api/stop"); $("msg").innerHTML = "Stopped. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not stopped: " + e.message; }
  confirming = false; lockAll(false); await load();
};
$("cancelBtn").onclick = () => { confirming = false; $("msg").textContent = ""; render(); };
$("resumeBtn").onclick = async () => {
  lockAll(true); $("msg").textContent = "Restoring on Concordium…";
  try { const j = await post("/api/resume"); $("msg").innerHTML = "Resumed. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not resumed: " + e.message; }
  lockAll(false); await load();
};
$("demoBtn").onclick = async () => {
  lockAll(true); $("msg").textContent = "Asking the agent…";
  try { const j = await post("/api/demo/purchase"); $("msg").textContent = j.result; } catch (e) { $("msg").textContent = e.message; }
  lockAll(false); await load();
};
load(); setInterval(() => { if (!confirming) load(); }, 4000);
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
