/**
 * The HTTP side of wallet sign-in, shared by the owner page and the merchant console.
 *
 * Without sign-in a console is for this machine only: it answers only requests addressed to a loopback host
 * (127.0.0.1, localhost, [::1]), so neither a reverse proxy nor a DNS-rebinding page can reach it. With sign-in,
 * reads need a session cookie (HttpOnly, SameSite=Strict, Secure on https) and state-changing requests also need
 * the session's anti-forgery token in a header and, when the browser sends one, an Origin matching the site.
 */
import type express from "express";
import { WalletSignIn, type Session } from "../core/signin.js";

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export interface SignInHttp {
  signIn: WalletSignIn;
  /** Cookie name: __Host- prefixed (and Secure) when the site is https. */
  cookie: string;
  secure: boolean;
}

export function signInHttp(signIn: WalletSignIn): SignInHttp {
  const secure = signIn.site.startsWith("https://");
  return { signIn, secure, cookie: secure ? "__Host-signet_session" : "signet_session" };
}

function cookieValue(req: express.Request, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionOf(h: SignInHttp, req: express.Request): Session | undefined {
  return h.signIn.session(cookieValue(req, h.cookie));
}

/** Without sign-in: refuse anything not addressed to this machine. */
export function loopbackOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (LOOPBACK.test(String(req.headers.host ?? ""))) return next();
  res.status(403).type("text/plain").send("This page is for this machine only. To serve it publicly, set its public https URL (OWNER_PAGE_URL or MERCHANT_CONSOLE_URL) to turn on wallet sign-in.");
}

/** Reads: a signed-in session (API calls get JSON, pages get a short text). */
export function needSession(h: SignInHttp) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (sessionOf(h, req)) return next();
    if (req.path.startsWith("/api/")) return res.status(401).json({ error: "sign_in_required" });
    res.status(401).type("text/plain").send("Sign in on the main page first.");
  };
}

/** Writes: a session, its anti-forgery token in `header`, and (if sent) an Origin matching the site. */
export function needSessionAndToken(h: SignInHttp, header: string) {
  const site = new URL(h.signIn.site).origin;
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const s = sessionOf(h, req);
    if (!s) return res.status(401).json({ error: "sign_in_required" });
    const origin = req.get("origin");
    if (origin !== undefined && origin !== site) return res.status(403).json({ error: "wrong_origin" });
    if (req.get(header) !== s.csrf) return res.status(403).json({ error: "missing_token" });
    next();
  };
}

/** POST /api/signin/challenge {account}, POST /api/signin {id, signature}, GET /api/session, POST /api/signout. */
export function mountSignIn(app: express.Express, h: SignInHttp) {
  const site = new URL(h.signIn.site).origin;
  const sameSite = (req: express.Request) => req.get("origin") === undefined || req.get("origin") === site;
  app.post("/api/signin/challenge", async (req, res) => {
    if (!sameSite(req)) return res.status(403).json({ error: "wrong_origin" });
    const r = await h.signIn.challenge((req.body as { account?: unknown })?.account);
    if ("error" in r) return res.status(r.error === "not_allowed" ? 403 : 400).json(r);
    res.json(r);
  });
  app.post("/api/signin", async (req, res) => {
    if (!sameSite(req)) return res.status(403).json({ error: "wrong_origin" });
    const body = (req.body ?? {}) as { id?: unknown; signature?: unknown };
    const r = await h.signIn.complete(body.id, body.signature);
    if ("error" in r) return res.status(r.error === "not_allowed" ? 403 : 401).json(r);
    const maxAge = Math.max(0, Math.floor((r.expires - Date.now()) / 1000));
    res.setHeader("Set-Cookie", `${h.cookie}=${r.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${h.secure ? "; Secure" : ""}`);
    res.json({ account: r.account, csrf: r.csrf, expires: new Date(r.expires).toISOString() });
  });
  app.get("/api/session", (req, res) => {
    const s = sessionOf(h, req);
    if (!s) return res.status(401).json({ error: "sign_in_required" });
    res.setHeader("Cache-Control", "no-store");
    res.json({ account: s.account, csrf: s.csrf, expires: new Date(s.expires).toISOString() });
  });
  app.post("/api/signout", (req, res) => {
    if (!sameSite(req)) return res.status(403).json({ error: "wrong_origin" });
    h.signIn.end(cookieValue(req, h.cookie));
    res.setHeader("Set-Cookie", `${h.cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${h.secure ? "; Secure" : ""}`);
    res.json({ ok: true });
  });
}

/**
 * The page's sign-in script (plain JS, inlined in the page): finds the Concordium Browser Wallet, signs the
 * challenge with the selected account, and calls onSession(csrf). `who` names the expected signer in messages.
 */
export const SIGNIN_SCRIPT = `
async function ccdWallet(timeout) {
  if (window.concordium) return window.concordium;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => window.concordium ? resolve(window.concordium) : reject(new Error("No Concordium Browser Wallet in this browser.")), timeout || 4000);
    window.addEventListener("concordium#initialized", () => { clearTimeout(t); resolve(window.concordium); }, { once: true });
  });
}
async function signInWithWallet(who) {
  const w = await ccdWallet();
  const accounts = await w.requestAccounts();
  let account = w.getMostRecentlySelectedAccount ? await w.getMostRecentlySelectedAccount() : undefined;
  if (!account || !accounts.includes(account)) account = accounts[0];
  if (!account) throw new Error("Connect an account in your wallet first.");
  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  };
  const c = await post("/api/signin/challenge", { account });
  if (!c.ok) throw new Error(c.j.error === "not_allowed" ? "Account " + account.slice(0, 6) + "…" + account.slice(-4) + " is not " + who + ". Select that account in your wallet and try again." : "Could not start sign-in (" + (c.j.error || c.status) + ").");
  const signature = await w.signMessage(account, c.j.message);
  const s = await post("/api/signin", { id: c.j.id, signature });
  if (!s.ok) throw new Error("Sign-in refused (" + (s.j.error || s.status) + ").");
  return s.j;
}
`;
