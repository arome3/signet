import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuditLedger } from "../core/ledger.js";
import { checkCompanyProof, type CompanyProof } from "../core/proofs.js";
import type { AgentRegistry, PresentationChecker } from "../core/types.js";
import type { Receipt } from "../core/protocol.js";
import { buildReceiptProof } from "../core/receipt.js";
import { TOKENS } from "../owner/console.js";
import type { WalletSignIn } from "../core/signin.js";
import { loopbackOnly, mountSignIn, needSession, SIGNIN_SCRIPT, signInHttp } from "../owner/signin-http.js";
import { REASON_WORDS } from "../owner/words.js";
import type { MerchantView } from "./merchant.js";
import { merchantSnapshot } from "./snapshot.js";
import { FAVICON_LINK } from "../core/brand.js";

/** The merchant's own identity, as a buyer would check it: registry badge, business identity provider, company proof. */
export interface MerchantIdentity {
  verified: boolean;
  business: boolean;
  identityProvider?: number;
  legalName?: string;
  legalCountry?: string;
  issues: string[];
}

/** What the merchant console needs from its surroundings: the mock merchant offline, FreshMart on testnet live. */
export interface MerchantBackend {
  name: string;
  badge: string;
  domain?: string;
  network: string;
  decimals: number;
  asset: string;
  /** The merchant's ledger, read fresh on every call. */
  ledger(): AuditLedger;
  /** The merchant app's in-memory state (clearing records, log checkpoint), when it runs in this process. */
  view?(): MerchantView | undefined;
  explorer?: (tx: string) => string;
  /** Read once and cached: the merchant's badge and company proof, checked the way a buyer checks them. */
  identity?(): Promise<MerchantIdentity>;
}

/**
 * The merchant's own identity, checked the way a buyer checks it: its badge in the Agent Registry, the identity
 * provider behind the badge owner, and its company proof (legal name and country from a business IdP).
 */
export async function checkOwnIdentity(
  badge: string,
  registry: AgentRegistry,
  company?: { proof?: CompanyProof; checker: PresentationChecker; businessIssuers: number[] },
): Promise<MerchantIdentity> {
  const v = await registry.check(badge);
  const c = company?.proof ? await checkCompanyProof(company.proof, { badge, accounts: [v.owner, v.agentWallet], businessIssuers: company.businessIssuers }, company.checker) : undefined;
  return {
    verified: v.verified,
    business: v.ownerKind === "business",
    identityProvider: v.identityProvider,
    legalName: c?.ok ? c.legalName : undefined,
    legalCountry: c?.ok ? c.legalCountry : undefined,
    issues: [...v.issues, ...(c?.issues ?? (company ? ["company_proof_missing"] : []))],
  };
}

/**
 * Reason codes in the merchant's words. The owner page speaks to the owner ("you pressed Stop"); here the
 * same codes are about the buyer agent and its owner.
 */
export const MERCHANT_REASON_WORDS: Record<string, string> = {
  ...REASON_WORDS,
  credential_revoked: "its owner pressed Stop",
  credential_unverifiable: "its owner's Stop switch could not be checked",
  owner_declined: "its owner declined",
  buyer_not_verified: "the buyer's badge is not verified",
  missing_agent_badge_or_nonce: "no agent badge",
  buyer_not_agent_account: "the buyer is not an agent account",
  human_backed_agents_not_accepted: "you accept agent accounts only",
  mandate_missing: "no owner mandate",
  mandate_bad_signature: "the mandate signature is wrong",
  mandate_not_published: "the mandate is not published on the badge",
  mandate_owner_not_badge_owner: "the mandate's owner does not own the badge",
  payer_not_badge_account: "the payer is not the badge's account",
  payment_replayed: "a payment used before",
  order_expired: "the quote expired",
  order_already_paid: "the order was already paid",
  refund_window_closed: "the refund window had closed",
  refund_exceeds_payment: "the refund asked exceeds the payment",
  complaint_approval_required: "the owner did not approve the complaint",
  age_proof_not_given: "no proof of age",
  internal_error: "an internal error (refused to be safe)",
};

/**
 * The merchant console: today's sales, every order with its buyer agent, payment, receipt, signed delivery
 * note, complaint, refund and ruling, and the state of the merchant's log. Without sign-in it is for this
 * machine only (loopback hosts); with `signIn` (a public host) the merchant signs in with one of the shop's
 * Concordium accounts before anything is shown. Read-only either way:
 * refunds that the merchant's own delivery note supports are paid automatically, and contested complaints
 * are settled by the arbiter's signed ruling, so there is nothing for the merchant to press here.
 */
export class MerchantConsole {
  private server?: Server;
  private identity?: { at: number; value?: MerchantIdentity; pending?: Promise<MerchantIdentity | undefined> };

  constructor(
    private readonly b: MerchantBackend,
    private readonly opts: { signIn?: WalletSignIn } = {},
  ) {}

  app() {
    const app = express();
    app.disable("x-powered-by");
    const auth = this.opts.signIn ? signInHttp(this.opts.signIn) : undefined;
    if (!auth) app.use(loopbackOnly);
    app.use(express.json({ limit: "64kb" }));
    app.use((_req, res, next) => {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:",
      );
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "no-referrer");
      next();
    });
    const read = auth ? needSession(auth) : (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
    if (auth) mountSignIn(app, auth);
    app.get("/", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.type("html").send(pageHtml(this.b.name, Boolean(auth)));
    });
    app.get("/api/state", read, async (_req, res) => {
      try {
        res.json(await this.state());
      } catch (e) {
        res.status(500).json({ error: String((e as Error).message ?? e).slice(0, 200) });
      }
    });
    // The receipt with its Merkle inclusion proof, as the merchant serves it to buyers (202 until anchored).
    app.get("/receipts/:orderId", (req, res) => {
      const ledger = this.b.ledger();
      const entry = ledger.all.find((e) => e.type === "delivery" && e.orderId === req.params.orderId);
      const receipt = entry && (ledger.privateRecord(entry.seq)?.record as Receipt | undefined);
      if (!receipt) return res.status(404).json({ error: "unknown_receipt" });
      const proof = buildReceiptProof(ledger, receipt);
      res.status(proof ? 200 : 202).type("json").send(JSON.stringify(proof ?? { status: "pending_anchor", receipt }, null, 2));
    });
    return app;
  }

  private async merchantIdentity(): Promise<MerchantIdentity | undefined> {
    const get = this.b.identity;
    if (!get) return undefined;
    const c = this.identity;
    // A good answer is kept for the run; a failed read is retried after 30 s.
    if (c?.value?.verified || (c && Date.now() - c.at < 30_000)) return c.value ?? c.pending;
    const pending = get.call(this.b).then(
      (value) => ((this.identity = { at: Date.now(), value }), value),
      () => ((this.identity = { at: Date.now() }), undefined),
    );
    this.identity = { at: Date.now(), pending };
    return pending;
  }

  async state() {
    const ledger = this.b.ledger();
    const view = this.b.view?.();
    const snap = merchantSnapshot({ entries: ledger.all, privateRecord: (seq) => ledger.privateRecord(seq), clearing: view?.clearing(), log: view?.log(), asset: this.b.asset });
    const explorer = this.b.explorer;
    const txs = [...snap.orders.flatMap((o) => [o.paymentTx, o.refund?.tx]), snap.ledger.lastAnchor?.tx, snap.log?.anchorTx].filter((t): t is string => !!t);
    return {
      ...snap,
      merchant: { name: this.b.name, badge: this.b.badge, domain: this.b.domain, network: this.b.network, asset: this.b.asset, decimals: this.b.decimals, identity: await this.merchantIdentity() },
      chainVerified: ledger.verify().ok,
      inMemory: Boolean(view),
      readOnly: true,
      links: explorer ? Object.fromEntries(txs.map((t) => [t, explorer(t)])) : {},
    };
  }

  /** Listens on loopback by default; any other interface needs wallet sign-in (fail closed). */
  async start(port = 4041, host = "127.0.0.1"): Promise<string> {
    if (!this.opts.signIn && !/^(127\.0\.0\.1|localhost|::1)$/.test(host)) throw new Error(`refusing to serve the merchant console on ${host} without wallet sign-in`);
    await new Promise<void>((r) => (this.server = this.app().listen(port, host, () => r())));
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  close() {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function pageHtml(name: string, signIn = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signet · ${esc(name)}</title>${FAVICON_LINK}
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
.pill svg{width:14px;height:14px;flex:none}
.ok{background:var(--verified-soft);color:var(--verified)}.hold{background:var(--warning-soft);color:var(--warning)}.bad{background:var(--danger-soft);color:var(--danger)}
.neutral{background:transparent;color:var(--muted);border:1px solid var(--line-strong)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.trust{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px}
.big{font-size:30px;line-height:36px;font-family:"Red Hat Mono",ui-monospace,monospace;font-weight:500}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:16px 24px;margin:24px 0 0;padding-top:24px;border-top:1px solid var(--line)}
dt{margin-bottom:2px}dd{margin:0;font-family:"Red Hat Mono",ui-monospace,monospace;font-variant-numeric:tabular-nums}
.card{border:1px solid var(--line);border-radius:8px;background:var(--raised);padding:20px 24px;margin-top:16px}
.card .top{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}
.card .amount{font-family:"Red Hat Mono",ui-monospace,monospace;font-weight:500}
.items{margin:12px 0 0;padding:0;list-style:none;display:grid;gap:2px}
.items li{display:flex;justify-content:space-between;gap:12px}
.items .mono{color:var(--muted)}
.facts{margin:12px 0 0;padding:12px 0 0;border-top:1px solid var(--line);display:grid;gap:4px}
.complaint{border-left:3px solid var(--warning)}
.complaint.settled{border-left-color:var(--line-strong)}
.says{display:grid;gap:8px;margin-top:12px}
.says>div{padding:12px 16px;border-radius:8px;background:var(--vellum)}
.empty{color:var(--muted);margin-top:16px}
button{font:600 15px/20px inherit;font-family:inherit;padding:10px 18px;border-radius:8px;border:1px solid var(--line-strong);background:transparent;color:var(--ink);cursor:pointer}
.seg{display:inline-flex;border:1px solid var(--line-strong);border-radius:8px;overflow:hidden}
.seg button{border:0;border-radius:0;padding:6px 12px;font-size:13px}
.seg button[aria-pressed="true"]{background:var(--jasper);color:var(--on-jasper)}
.away{list-style:none;padding:0;margin:12px 0 0}
.away li{padding:8px 0;border-bottom:1px solid var(--line);display:flex;gap:12px;flex-wrap:wrap}
.away time{color:var(--muted);font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums}
.seal{display:flex;gap:12px;align-items:flex-start}
.seal>svg{width:28px;height:28px;color:var(--brass);flex:none;margin-top:2px}
.mono{word-break:break-all}
main[data-locked]>:not(.keep){display:none}
.sheet{margin-top:24px;padding:24px;border:1px solid var(--line);border-top:3px solid var(--brass);border-radius:14px;background:var(--raised);box-shadow:var(--shadow)}
.sheet h2{font-size:19px;margin:6px 0 4px}.sheet p{margin:4px 0}
button.primary{background:var(--jasper);border-color:var(--jasper);color:var(--on-jasper)}
@media (max-width:520px){main{padding:24px 16px 48px}.card{padding:16px}}
</style></head><body>
<header><span class="word">Signet</span><span class="row"><span class="caption" id="net"></span><span class="caption" id="who"></span><button id="signoutBtn" hidden>Sign out</button></span></header>
<main>
<div class="label keep">Merchant</div>
<h1 class="keep" id="title">${esc(name)}</h1>
<p class="lead keep" id="lead">Loading…</p>
<div class="sheet keep" id="signin" hidden><span class="label">Sign in</span><h2>Sign in with the shop's Concordium account</h2>
<p>Only ${esc(name)}'s own accounts can open this console. Your wallet signs a one-time message; it moves no funds.</p>
<div class="row" style="margin-top:16px"><button class="primary" id="signinBtn">Sign in with wallet</button></div><p class="caption" id="signinMsg" role="status" aria-live="polite"></p></div>
<div class="trust" id="trust"></div>
<p class="caption" id="badge"></p>

<section aria-labelledby="todayTitle"><div class="label" id="todayTitle">Sales today</div>
<div class="row" style="align-items:baseline;gap:12px;margin-top:8px"><span class="big" id="sales">–</span><span class="caption" id="net2"></span></div>
<dl id="counts"></dl></section>

<section id="complaintBox" hidden aria-labelledby="complaintTitle"><div class="label">Clearing</div><h2 style="margin-top:4px" id="complaintTitle">Complaints</h2><div id="complaints"></div></section>

<section aria-labelledby="ordersTitle"><div class="row" style="justify-content:space-between"><div><div class="label">History</div><h2 style="margin-top:4px" id="ordersTitle">Orders</h2></div>
<div class="seg" role="group" aria-label="Show orders"><button id="fToday" aria-pressed="true">Today</button><button id="fAll" aria-pressed="false">All</button></div></div><div id="orders"></div></section>

<section id="awayBox" hidden aria-labelledby="awayTitle"><div class="label">At the door</div><h2 style="margin-top:4px" id="awayTitle">Agents turned away</h2><ul class="away" id="away"></ul></section>

<section><div class="seal" id="seal"></div><p class="caption" id="foot"></p></section>
<div id="msg" role="status" aria-live="polite"></div>
</main>
<script>
const SIGNIN = ${signIn};
${SIGNIN_SCRIPT}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const svg = (d) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
const I = {
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  undo: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  alert: svg('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'),
  scale: svg('<path d="M12 3v18M7 21h10M5 7h14M5 7l-3 7a3 3 0 0 0 6 0zM19 7l-3 7a3 3 0 0 0 6 0z"/>'),
  building: svg('<rect x="4" y="2" width="16" height="20" rx="1"/><path d="M9 22v-4h6v4M8 6h.01M12 6h.01M16 6h.01M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  seal: svg('<circle cx="12" cy="9" r="6"/><path d="m9 14.5-1.5 7L12 19l4.5 2.5-1.5-7"/><path d="m9.5 9 1.8 1.8L14.8 7.3"/>'),
};
const pill = (cls, icon, word) => '<span class="pill ' + cls + '">' + I[icon] + esc(word) + '</span>';
let S;
const amt = (atomic, asset) => {
  if (atomic === undefined || atomic === null || atomic === "") return "–";
  const d = S.merchant.decimals, s = String(atomic).padStart(d + 1, "0");
  const whole = s.slice(0, s.length - d), frac = s.slice(s.length - d).replace(/0+$/, "");
  return whole + "." + frac.padEnd(2, "0") + " " + (asset || S.merchant.asset);
};
const REASONS = ${JSON.stringify(MERCHANT_REASON_WORDS).replace(/</g, "\\u003c")};
const say = (r) => {
  let [k, v] = String(r).replace(/^mandate:/, "").split(":");
  if (!REASONS[k] && k.startsWith("complaint_")) k = k.slice(10);
  return esc((REASONS[k] || k.replace(/_/g, " ")) + (v ? " (" + v + ")" : ""));
};
const short = (h) => h ? (h.length > 18 ? h.slice(0, 10) + "…" + h.slice(-4) : h) : "";
const link = (tx, word) => tx ? (S.links[tx] ? '<a href="' + esc(S.links[tx]) + '" target="_blank" rel="noopener">' + esc(word) + ' <span class="mono">' + esc(short(tx)) + '</span></a>' : esc(word) + ' <span class="mono">' + esc(short(tx)) + '</span>') : "";
const nameOf = (o, sku) => { const l = o.items.find((i) => i.sku === sku); return l ? l.name : sku; };
const failedWords = (o, f) => { const [k, sku, n] = String(f).split(":"); return k === "missing" ? n + " × " + nameOf(o, sku) + " missing" : k === "unexpected" ? n + " × " + sku + " not ordered" : k === "condition" ? sku + " (" + k + ")" : f; };
const STATUS = {
  paid: () => pill("ok", "check", "Paid"),
  refused: () => pill("bad", "x", "Refused"),
  refunded: () => pill("neutral", "undo", "Refunded"),
  disputed: () => pill("hold", "alert", "Disputed"),
  ruled: () => pill("neutral", "scale", "Ruled"),
  awaiting_payment: () => pill("hold", "clock", "Awaiting payment"),
  not_completed: () => pill("hold", "clock", "Not completed"),
  negotiated: () => pill("neutral", "check", "Negotiated"),
};
let filter = "today";
const isToday = (iso) => new Date(iso).toDateString() === new Date().toDateString();
const time = (iso) => esc(new Date(iso).toLocaleString());
const html = {};
function setHTML(id, h) { if (html[id] !== h) { html[id] = h; $(id).innerHTML = h; } }

function complaintCard(o) {
  const c = o.complaint, d = o.delivery || {};
  const open = o.status === "disputed";
  const asks = c.failed ? c.failed.map((f) => failedWords(o, f)).join(", ") : "details not in memory";
  const note = d.lines ? (d.shortfall && d.shortfall.length ? d.shortfall.map((f) => failedWords(o, f)).join(", ") : "everything delivered as ordered") : "not in memory (the merchant restarted)";
  const verdict = c.noteConfirms === true ? "Your note confirms the claim, so it was refunded at once."
    : open ? "Your note does not support the claim, so it is contested. The arbiter's signed ruling settles it; nothing to do here."
    : o.ruling ? "The arbiter ruled: " + (o.ruling.outcome === "refunded" ? amt(o.ruling.refund, o.asset) + " refunded" : "complaint rejected") + (o.ruling.reason ? " (" + esc(o.ruling.reason) + ")" : "") + "."
    : "";
  return '<div class="card complaint' + (open ? "" : " settled") + '"><div class="top"><div><h2>' + esc(o.orderId) + ' <span class="amount">' + amt(c.refund, o.asset) + '</span></h2><div class="caption">Filed ' + (c.filedAt ? time(c.filedAt) : "") + ' · buyer <span class="mono">' + esc(short(o.buyer)) + '</span></div></div>' +
    (open ? pill("hold", "alert", "Open, with the arbiter") : (STATUS[o.status] || STATUS.paid)()) + '</div>' +
    '<div class="says"><div><div class="label">The buyer’s owner says</div>' + esc(asks) + (c.refund ? "; asks " + amt(c.refund, o.asset) + " back." : ".") + '</div>' +
    '<div><div class="label">Your signed delivery note says</div>' + esc(note) + (d.noteHash ? ' <span class="caption mono">' + esc(short(d.noteHash)) + '</span>' : "") + '</div></div>' +
    (verdict ? '<p class="caption">' + verdict + '</p>' : "") + '</div>';
}

function orderCard(o) {
  const items = o.items.length ? '<ul class="items">' + o.items.map((l) => '<li><span>' + esc(l.qty + " × " + l.name) + '</span><span class="mono">' + amt(String(BigInt(l.unitPrice) * BigInt(l.qty)), o.asset) + '</span></li>').join("") + '</ul>' : "";
  const facts = [];
  if (o.status === "refused") facts.push("Refused: " + (o.reasons.map(say).join(", ") || "no reason recorded") + ".");
  if (o.status === "awaiting_payment") facts.push("Quoted. The buyer has not paid yet." + (o.negotiation ? " " + o.negotiation.rounds + " counter-offer(s) so far." : ""));
  if (o.status === "negotiated" && o.negotiation) facts.push("Agreed at " + amt(o.negotiation.price, o.asset) + " after " + o.negotiation.rounds + " signed round(s); this quote was replaced by a new offer at that price.");
  if (o.discount) facts.push("Negotiated: " + amt(o.discount, o.asset) + " off your listed prices.");
  if (o.hold) facts.push(o.hold.captured === undefined ? "Held in the buyer's lock: " + amt(o.hold.held, o.asset) + ", payable only to you, captured on delivery." + (o.hold.used ? " " + o.hold.used + " unit(s) used so far." : "") : amt(o.hold.captured, o.asset) + " captured" + (o.hold.used !== undefined ? " for " + o.hold.used + " unit(s) used" : " for what you delivered") + (o.hold.released && o.hold.released !== "0" ? "; you released " + amt(o.hold.released, o.asset) + " back to the buyer." : "."));
  if (o.status === "not_completed") facts.push("Quoted, never paid. The buyer's own checks may have stopped it.");
  if (o.ownerApproval) facts.push("Outside the buyer's mandate: its owner approved it" + (o.ownerApproval.method && /wallet/.test(o.ownerApproval.method) ? " in their Concordium wallet." : "."));
  if (o.ageOver && o.paymentTx) facts.push("Age " + o.ageOver + "+ proven with zero knowledge.");
  if (o.paymentTx) facts.push(link(o.paymentTx, "Payment") + (o.payer ? ' <span class="caption">from <span class="mono">' + esc(short(o.payer)) + '</span></span>' : ""));
  if (o.receiptHash) facts.push('<a href="/receipts/' + encodeURIComponent(o.orderId) + '" target="_blank" rel="noopener">Receipt</a> <span class="caption">signed, with its Merkle proof once anchored</span>');
  if (o.delivery) facts.push("Delivery note signed" + (o.delivery.shortfall ? (o.delivery.shortfall.length ? ": " + esc(o.delivery.shortfall.map((f) => failedWords(o, f)).join(", ")) + "." : ": delivered in full.") : "."));
  if (o.complaint && o.status === "disputed") facts.push("Complaint open, with the arbiter.");
  if (o.refund) facts.push((o.refund.amount ? amt(o.refund.amount, o.asset) + " refunded" : "Refunded") + (o.refund.by === "arbiter" ? " on the arbiter's ruling" : o.refund.by === "merchant" ? " by you, as your note showed" : "") + (o.refund.tx ? " · " + link(o.refund.tx, "Refund") : ""));
  if (o.status === "ruled" && o.ruling) facts.push("The arbiter rejected the complaint" + (o.ruling.reason ? ": " + esc(o.ruling.reason) : "") + ".");
  if (o.laterRefusals.length) facts.push("Complaint refused: " + o.laterRefusals.map(say).join(", ") + ".");
  if (o.finality && (o.refund || o.status === "ruled")) facts.push('<span class="caption">' + (o.finality === "final" ? "Final." : "Provisional until " + time(o.provisionalUntil) + " (open to appeal).") + '</span>');
  return '<div class="card"><div class="top"><div><h2>' + esc(o.orderId) + ' <span class="amount">' + amt(o.total, o.asset) + '</span></h2><div class="caption">' + time(o.at) + (o.categories.length ? " · " + esc(o.categories.join(", ")) : "") + (o.buyer ? ' · agent <span class="mono">' + esc(short(o.buyer)) + '</span>' : "") + '</div></div>' + (STATUS[o.status] || STATUS.awaiting_payment)() + '</div>' + items + (facts.length ? '<div class="facts">' + facts.map((f) => "<span>" + f + "</span>").join("") + '</div>' : "") + '</div>';
}

function render() {
  const M = S.merchant, id = M.identity, T = S.today;
  $("net").textContent = M.network;
  $("lead").textContent = "What agents bought from " + M.name + ", what their owners approved, and how each order cleared. Read from your own ledger.";
  const trust = id ? [
    id.verified ? pill("ok", "check", "Badge verified") : pill("bad", "x", "Badge not verified"),
    id.business ? pill("ok", "building", "Business identity" + (id.identityProvider !== undefined ? " (identity provider " + id.identityProvider + ")" : "")) : pill("hold", "clock", "No business identity"),
    id.legalName ? pill("ok", "check", "Company: " + id.legalName + (id.legalCountry ? " (" + id.legalCountry + ")" : "")) : "",
  ] : [pill("hold", "clock", "Identity not checked")];
  if (M.domain) trust.push(pill("neutral", "globe", M.domain));
  setHTML("trust", trust.join(""));
  setHTML("badge", 'Badge <span class="mono">' + esc(M.badge) + '</span>');
  $("sales").textContent = amt(T.sales);
  $("net2").textContent = BigInt(T.refunds) > 0n ? amt(T.refunds) + " refunded · " + amt(T.net) + " net" : "nothing refunded";
  const dl = [["Paid orders", T.paid], ["Refused", T.refused], ["Open complaints", S.openComplaints]];
  setHTML("counts", dl.map(([k, v]) => '<div><dt class="label">' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join(""));

  const complaints = S.orders.filter((o) => o.complaint).sort((a, b) => (a.status === "disputed" ? -1 : 0) - (b.status === "disputed" ? -1 : 0));
  $("complaintBox").hidden = !complaints.length;
  setHTML("complaints", complaints.map(complaintCard).join(""));

  const shown = S.orders.filter((o) => filter === "all" || isToday(o.at));
  setHTML("orders", shown.length ? shown.map(orderCard).join("") : '<p class="empty">' + (filter === "today" ? "No orders today." : "No orders yet.") + '</p>');
  $("awayBox").hidden = !S.turnedAway.length;
  setHTML("away", S.turnedAway.slice(0, 20).map((t) => '<li><time>' + time(t.at) + '</time><span>' + (t.buyer ? 'Agent <span class="mono">' + esc(short(t.buyer)) + '</span>: ' : "No badge: ") + t.reasons.map(say).join(", ") + '.</span></li>').join(""));

  const L = S.ledger, log = S.log;
  const parts = [S.chainVerified ? pill("ok", "check", "Hash chain verified") : pill("bad", "x", "Hash chain broken"),L.entries + " entries", 'head <span class="mono">' + esc(short(L.head || "")) + '</span>'];
  const anchored = L.lastAnchor ? "Last anchored on Concordium in " + link(L.lastAnchor.tx, "tx") + (L.unanchored ? ", " + L.unanchored + " entries since" : "") + "." : "Not anchored yet.";
  const witnessed = log ? " Log checkpoint of " + log.size + " entries, " + (log.witnessed ? "cosigned by the witness" : "not witnessed") + (log.anchorTx ? ", anchored in " + link(log.anchorTx, "tx") : "") + "." : "";
  setHTML("seal", I.seal + '<div><div class="label">Your ledger</div><div>' + parts.join(" · ") + '.</div><div class="caption">' + anchored + witnessed + '</div></div>');
  setHTML("foot", "Read-only. Refunds your own signed delivery note supports are paid automatically; contested complaints are settled by the arbiter's signed ruling, so there is nothing to press here." + (S.inMemory ? "" : " Delivery notes and complaints are shown in full only while the merchant runs in this process."));
}

let timer;
async function load() {
  try {
    const r = await fetch("/api/state");
    if (r.status === 401) return locked();
    S = await r.json(); render(); $("msg").textContent = "";
  } catch (e) { $("msg").textContent = "Could not load: " + e.message; }
}
function locked() {
  S = undefined; clearInterval(timer); timer = undefined;
  document.querySelector("main").dataset.locked = "1";
  $("signin").hidden = false; $("signoutBtn").hidden = true; $("who").textContent = "";
  $("lead").textContent = "Sign in to see sales, orders and complaints.";
}
function signedIn(j) {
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
  if (!timer) timer = setInterval(load, 2000);
}
$("signinBtn").onclick = async () => {
  $("signinBtn").disabled = true; $("signinMsg").style.color = ""; $("signinMsg").textContent = "Approve the sign-in in your wallet…";
  try { signedIn(await signInWithWallet("one of this shop's accounts")); await boot(); }
  catch (e) { $("signinMsg").textContent = String((e && e.message) || e); $("signinMsg").style.color = "var(--danger)"; }
  $("signinBtn").disabled = false;
};
$("signoutBtn").onclick = async () => { await fetch("/api/signout", { method: "POST" }).catch(() => {}); locked(); };
$("fToday").onclick = () => { filter = "today"; $("fToday").setAttribute("aria-pressed", "true"); $("fAll").setAttribute("aria-pressed", "false"); render(); };
$("fAll").onclick = () => { filter = "all"; $("fAll").setAttribute("aria-pressed", "true"); $("fToday").setAttribute("aria-pressed", "false"); render(); };
boot();
</script></body></html>`;
}
