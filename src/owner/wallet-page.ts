import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomHex } from "../core/canonical.js";
import type { PresentationWallet } from "../core/types.js";
import { FAVICON_LINK } from "../core/brand.js";

/**
 * The owner's side of a proof request, in the Concordium Browser Wallet. Each request gets a page at
 * http://127.0.0.1:<port>/r/<128-bit id> showing exactly what is being approved; "Approve" hands the
 * anchored request to the wallet (`window.concordium.requestVerifiablePresentationV1`), which shows it
 * again, asks the owner, and returns a zero-knowledge presentation. "Decline", closing the page or the
 * timeout all mean no.
 *
 * Only loopback is served and each URL is single-use. The page holds no keys and cannot approve on its
 * own: the presentation is made inside the wallet and checked by the merchant against the chain.
 */
export class BrowserWalletPage implements PresentationWallet {
  private server?: Server;
  private readonly pending = new Map<string, { request: unknown; title: string; text: string; done: (p: unknown | undefined) => void }>();

  constructor(
    private readonly opts: { port?: number; timeoutMs?: number; announce?: (url: string, title: string) => void } = {},
  ) {}

  async start(): Promise<string> {
    if (this.server) return this.base();
    const app = express();
    app.disable("x-powered-by");
    app.use((_req, res, next) => {
      // 'wasm-unsafe-eval': the Concordium wallet's injected provider compiles WebAssembly inside the page;
      // without it, window.concordium never appears (found in the first live run, 17 Nov 2026).
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "no-referrer");
      next();
    });
    app.use(express.json({ limit: "512kb" }));
    // The bare address says where the request is, but never names it: the single-use link is the only
    // thing that keeps other pages from answering, so it appears only in the terminal.
    app.get("/", (_req, res) =>
      res.type("text/plain").send(this.pending.size ? "A request is waiting. Open the full link printed in your terminal (it ends in /r/ and a long code)." : "No request is waiting."),
    );
    app.get("/r/:id", (req, res) => {
      const p = this.pending.get(req.params.id);
      if (!p) return res.status(404).type("text/plain").send("This request was answered or has expired.");
      res.type("html").send(page(p.title, p.text, p.request));
    });
    app.post("/r/:id", (req, res) => {
      const p = this.pending.get(req.params.id);
      if (!p) return res.status(404).json({ error: "unknown_or_answered" });
      this.pending.delete(req.params.id);
      const body = req.body as { presentation?: unknown; declined?: boolean };
      const ok = !body.declined && body.presentation && typeof body.presentation === "object";
      p.done(ok ? body.presentation : undefined);
      res.json({ ok: true });
    });
    await new Promise<void>((resolve) => (this.server = app.listen(this.opts.port ?? 0, "127.0.0.1", () => resolve())));
    return this.base();
  }

  private base() {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async present(request: unknown, display: { title: string; text: string }): Promise<unknown | undefined> {
    const base = await this.start();
    const id = randomHex(16);
    const answer = new Promise<unknown | undefined>((done) => this.pending.set(id, { request, ...display, done }));
    const url = `${base}/r/${id}`;
    (this.opts.announce ?? ((u, t) => console.log(`\n[owner] ${t}\n        Open ${u} and answer in your Concordium Browser Wallet.`)))(url, display.title);
    const timeout = new Promise<undefined>((r) => (setTimeout(r, this.opts.timeoutMs ?? 10 * 60_000) as unknown as { unref(): void }).unref());
    const result = await Promise.race([answer, timeout]);
    this.pending.delete(id);
    return result;
  }

  close() {
    for (const p of this.pending.values()) p.done(undefined);
    this.pending.clear();
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = undefined;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** JSON for a <script type="application/json"> block: no "</script>" break-out. */
const jsonBlock = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

function page(title: string, text: string, request: unknown): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signet approval</title>${FAVICON_LINK}
<style>
:root{--bg:#f6f5f1;--fg:#16181d;--muted:#5b616e;--card:#fff;--line:#e3e1da;--accent:#1f4fd1;--ok:#11734b;--bad:#a4262c}
@media (prefers-color-scheme:dark){:root{--bg:#121316;--fg:#eceae4;--muted:#a3a7b0;--card:#1b1d22;--line:#2c2f36;--accent:#7aa2ff;--ok:#4cc38a;--bad:#ff7a7f}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:560px;margin:48px auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
.k{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
h1{font-size:22px;margin:6px 0 14px}
blockquote{margin:0 0 18px;padding:14px 16px;border-left:3px solid var(--accent);background:color-mix(in srgb,var(--accent) 7%,transparent);border-radius:6px}
.row{display:flex;gap:10px;flex-wrap:wrap}
button{font:inherit;padding:10px 18px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
small{color:var(--muted);display:block;margin-top:14px}
#status{margin-top:14px;min-height:1.5em}
.ok{color:var(--ok)}.bad{color:var(--bad)}
</style></head><body><main><div class="card">
<div class="k">Signet · request from your agent</div>
<h1>${esc(title)}</h1>
<blockquote>${esc(text)}</blockquote>
<div class="row"><button class="primary" id="approve">Approve in Concordium wallet</button><button id="decline">Decline</button></div>
<div id="status" role="status"></div>
<small>Your wallet will show this request again and prove it from your identity with zero knowledge. Nothing is revealed unless the wallet says so. The proof works for this one request only.</small>
</div></main>
<script type="application/json" id="req">${jsonBlock(request)}</script>
<script>
const request = JSON.parse(document.getElementById("req").textContent);
const status = (t, c) => { const s = document.getElementById("status"); s.textContent = t; s.className = c || ""; };
const send = (body) => fetch(location.pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const lock = () => document.querySelectorAll("button").forEach((b) => (b.disabled = true));
function provider(timeout = 4000) {
  return new Promise((resolve, reject) => {
    if (window.concordium) return resolve(window.concordium);
    const t = setTimeout(() => (window.concordium ? resolve(window.concordium) : reject(new Error("Concordium Browser Wallet not found"))), timeout);
    window.addEventListener("concordium#initialized", () => { clearTimeout(t); resolve(window.concordium); }, { once: true });
  });
}
document.getElementById("approve").onclick = async () => {
  try {
    status("Waiting for your wallet…");
    const w = await provider();
    // The wallet answers proof requests only from sites the owner has connected ("Site is not whitelisted"),
    // so ask to connect first; a site already connected returns at once.
    status("Connect this page in your wallet, then approve…");
    await w.requestAccounts();
    const vp = await w.requestVerifiablePresentationV1(request);
    lock();
    await send({ presentation: typeof vp.toJSON === "function" ? vp.toJSON() : vp });
    status("Approved. Your agent has the proof; you can close this tab.", "ok");
  } catch (e) { status(String((e && e.message) || e), "bad"); }
};
document.getElementById("decline").onclick = async () => { lock(); await send({ declined: true }); status("Declined. Your agent will not pay.", "bad"); };
</script></body></html>`;
}
