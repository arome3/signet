/**
 * Sign in with a Concordium account: the page asks for a one-time challenge, the person signs it in their own
 * wallet (signMessage), and the server checks that signature against the account's keys on chain. Only the
 * accounts the page names may sign in (the owner page: the mandate's owner; the merchant console: the shop's
 * accounts). No passwords: the wallet is the login.
 *
 * Challenges are single use and expire in minutes; sessions are random ids held in memory (a restart signs
 * everyone out) and each carries its own anti-forgery token, which state-changing requests must send back.
 * A check that cannot run (chain unreachable, bad signature shape) is a refusal.
 */
import { randomHex } from "./canonical.js";
import type { AccountVerifier } from "./types.js";

export interface SignInConfig {
  /** The page's public origin, written into the message the wallet shows (e.g. https://owner.arnen.ai). */
  site: string;
  /** What the person is signing in to, for the message: "Kit's owner page". */
  purpose: string;
  /** The accounts allowed to sign in, read on every attempt. */
  accounts(): string[] | Promise<string[]>;
  verifier: AccountVerifier;
  /** Session lifetime (default 12 hours) and challenge lifetime (default 5 minutes). */
  sessionMs?: number;
  challengeMs?: number;
  now?: () => number;
}

export interface Session {
  account: string;
  /** Anti-forgery token: state-changing requests carry it in a header. */
  csrf: string;
  expires: number;
}

export type SignInError = "not_allowed" | "unknown_or_used_challenge" | "challenge_expired" | "bad_signature" | "bad_request";

const MAX_CHALLENGES = 256;
const MAX_SESSIONS = 64;
/** Only a shape check (the allow list is the real one): Concordium addresses are 50 base58 characters. */
const ACCOUNT = /^[A-Za-z0-9]{20,64}$/;

/** The text the wallet shows and signs. Every line binds something: the site, the account, a fresh nonce, the time window. */
export function signInMessage(c: { site: string; purpose: string; account: string; nonce: string; issued: number; expires: number }): string {
  return [
    `Sign in to ${c.purpose}`,
    `Site: ${c.site}`,
    `Account: ${c.account}`,
    `Nonce: ${c.nonce}`,
    `Issued: ${new Date(c.issued).toISOString()}`,
    `Expires: ${new Date(c.expires).toISOString()}`,
    "This only proves you hold the account. It moves no funds and signs no transaction.",
  ].join("\n");
}

export class WalletSignIn {
  private readonly challenges = new Map<string, { account: string; message: string; expires: number }>();
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;

  constructor(private readonly cfg: SignInConfig) {
    this.now = cfg.now ?? Date.now;
  }

  get site(): string {
    return this.cfg.site;
  }

  private async allowed(account: string): Promise<boolean> {
    try {
      return (await this.cfg.accounts()).includes(account);
    } catch {
      return false;
    }
  }

  /** A one-time message for this account to sign, or a refusal if the account may not sign in here. */
  async challenge(account: unknown): Promise<{ id: string; message: string } | { error: SignInError }> {
    if (typeof account !== "string" || !ACCOUNT.test(account)) return { error: "bad_request" };
    if (!(await this.allowed(account))) return { error: "not_allowed" };
    this.sweep();
    const issued = this.now();
    const expires = issued + (this.cfg.challengeMs ?? 5 * 60_000);
    const id = randomHex(16);
    const message = signInMessage({ site: this.cfg.site, purpose: this.cfg.purpose, account, nonce: randomHex(16), issued, expires });
    this.challenges.set(id, { account, message, expires });
    while (this.challenges.size > MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value!);
    return { id, message };
  }

  /** Checks the wallet's signature on a challenge (used once, whatever the outcome) and opens a session. */
  async complete(id: unknown, signature: unknown): Promise<({ id: string } & Session) | { error: SignInError }> {
    if (typeof id !== "string" || signature === undefined || signature === null) return { error: "bad_request" };
    const c = this.challenges.get(id);
    if (!c) return { error: "unknown_or_used_challenge" };
    this.challenges.delete(id);
    if (this.now() > c.expires) return { error: "challenge_expired" };
    if (!(await this.allowed(c.account))) return { error: "not_allowed" };
    let ok = false;
    try {
      ok = await this.cfg.verifier.verify(c.account, c.message, signature);
    } catch {
      ok = false;
    }
    if (!ok) return { error: "bad_signature" };
    this.sweep();
    const session: Session = { account: c.account, csrf: randomHex(16), expires: this.now() + (this.cfg.sessionMs ?? 12 * 3600_000) };
    const sid = randomHex(32);
    this.sessions.set(sid, session);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return { id: sid, ...session };
  }

  /** The live session for this id, if any (expired ones are dropped). */
  session(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (this.now() > s.expires) {
      this.sessions.delete(id);
      return undefined;
    }
    return s;
  }

  end(id: string | undefined): void {
    if (id) this.sessions.delete(id);
  }

  private sweep() {
    const t = this.now();
    for (const [k, c] of this.challenges) if (t > c.expires) this.challenges.delete(k);
    for (const [k, s] of this.sessions) if (t > s.expires) this.sessions.delete(k);
  }
}
