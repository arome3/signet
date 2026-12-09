import { mandateHash } from "../src/core/mandate.js";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { WalletSignIn } from "../src/core/signin.js";
import { OwnerConsole } from "../src/owner/console.js";
import { MerchantConsole } from "../src/seller/console.js";
import { publicSignIn } from "../src/app/app.js";

describe("wallet sign-in (core)", () => {
  let s: Scenario | undefined;
  afterEach(() => s?.close());

  const setup = async (now = { t: Date.parse("2026-11-24T10:00:00Z") }) => {
    s = await buildMockScenario({});
    const owner = s.signedMandate.mandate.owner;
    const signIn = new WalletSignIn({ site: "https://owner.example", purpose: "Kit's owner page", accounts: () => [owner], verifier: s.world.verifier(), now: () => now.t });
    return { s, owner, signIn, now, prover: s.world.prover(owner) };
  };

  it("lets the owner in with a wallet signature over a one-time message", async () => {
    const { owner, signIn, prover } = await setup();
    const c = await signIn.challenge(owner);
    if ("error" in c) throw new Error(c.error);
    expect(c.message).toContain("Site: https://owner.example");
    expect(c.message).toContain(`Account: ${owner}`);
    expect(c.message).toMatch(/moves no funds/);
    const r = await signIn.complete(c.id, await prover.sign(c.message));
    if ("error" in r) throw new Error(r.error);
    expect(r.account).toBe(owner);
    expect(signIn.session(r.id)?.csrf).toBe(r.csrf);
  });

  it("refuses other accounts, reused or expired challenges, and bad signatures", async () => {
    const { s, owner, signIn, prover, now } = await setup();
    const stranger = s.world.createAccount("human").address;
    expect(await signIn.challenge(stranger)).toEqual({ error: "not_allowed" });
    expect(await signIn.challenge("x")).toEqual({ error: "bad_request" });

    const c = (await signIn.challenge(owner)) as { id: string; message: string };
    // A stranger's signature over the owner's challenge does not verify against the owner's keys.
    expect(await signIn.complete(c.id, await s.world.prover(stranger).sign(c.message))).toEqual({ error: "bad_signature" });
    // The challenge was used up by that attempt, even though it failed.
    expect(await signIn.complete(c.id, await prover.sign(c.message))).toEqual({ error: "unknown_or_used_challenge" });

    const late = (await signIn.challenge(owner)) as { id: string; message: string };
    now.t += 6 * 60_000;
    expect(await signIn.complete(late.id, await prover.sign(late.message))).toEqual({ error: "challenge_expired" });
  });

  it("fails closed when the signature check cannot run, and sessions expire", async () => {
    const { owner, prover, now, signIn } = await setup();
    const broken = new WalletSignIn({ site: "https://owner.example", purpose: "p", accounts: () => [owner], verifier: { verify: async () => Promise.reject(new Error("node down")) }, now: () => now.t });
    const c = (await broken.challenge(owner)) as { id: string; message: string };
    expect(await broken.complete(c.id, await prover.sign(c.message))).toEqual({ error: "bad_signature" });
    const noList = new WalletSignIn({ site: "https://owner.example", purpose: "p", accounts: () => Promise.reject(new Error("chain down")), verifier: { verify: async () => true } });
    expect(await noList.challenge(owner)).toEqual({ error: "not_allowed" });

    const c2 = (await signIn.challenge(owner)) as { id: string; message: string };
    const r = (await signIn.complete(c2.id, await prover.sign(c2.message))) as { id: string };
    now.t += 13 * 3600_000;
    expect(signIn.session(r.id)).toBeUndefined();
  });
});

describe("owner page behind wallet sign-in", () => {
  let s: Scenario | undefined;
  let c: OwnerConsole | undefined;
  afterEach(() => (c?.close(), s?.close()));

  const page = async () => {
    s = await buildMockScenario({ credential: true });
    const owner = s.signedMandate.mandate.owner;
    let stopped = 0;
    const signIn = new WalletSignIn({ site: "http://127.0.0.1", purpose: "Kit's owner page", accounts: () => [owner], verifier: s.world.verifier() });
    c = new OwnerConsole(
      { agentName: "Kit", network: "test", decimals: 6, mandate: s.signedMandate, ledger: () => s!.kitLedger, credentialStatus: async () => "active", stop: async () => (stopped++, undefined) },
      { signIn },
    );
    const url = await c.start(0);
    return { url, owner, prover: s.world.prover(owner), stopped: () => stopped };
  };
  const json = (body: unknown, cookie?: string, extra: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...extra },
    body: JSON.stringify(body),
  });

  it("shows nothing private and holds no token until the owner signs in", async () => {
    const { url } = await page();
    const html = await (await fetch(url)).text();
    expect(html).toContain("let TOKEN = null");
    expect(html).toContain("Sign in with your wallet");
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(m[1])).not.toThrow();
    expect((await fetch(`${url}/api/state`)).status).toBe(401);
    expect((await fetch(`${url}/evidence/ord_x`)).status).toBe(401);
    expect((await fetch(`${url}/dispute/ord_x`)).status).toBe(401);
    expect((await fetch(`${url}/api/stop`, { method: "POST" })).status).toBe(401);
  });

  it("the signed-out seal shows only public chain facts, and an unread check is never shown as passed", async () => {
    s = await buildMockScenario({ credential: true });
    const owner = s.signedMandate.mandate.owner;
    const signIn = new WalletSignIn({ site: "http://127.0.0.1", purpose: "Kit's owner page", accounts: () => [owner], verifier: s.world.verifier() });
    let badge: () => Promise<{ active: boolean; mandateHash?: string }> = async () => ({ active: true, mandateHash: mandateHash(s!.signedMandate.mandate) });
    s.kitLedger.append({ type: "payment_settled", actor: "kit", data: { orderId: "ord_1", amount: "4300000", txHash: "ab".repeat(32) } });
    c = new OwnerConsole(
      { agentName: "Kit", network: "test", decimals: 6, mandate: s.signedMandate, ledger: () => s!.kitLedger, credentialStatus: async () => "active", badgeStatus: () => badge(), publicLinks: { badge: "https://ccdexplorer.io/testnet/instance/12802/0" } },
      { signIn },
    );
    const url = await c.start(0);
    const res = await fetch(`${url}/api/seal`);
    expect(res.status).toBe(200);
    const d = await res.json();
    expect(d).toMatchObject({ agentName: "Kit", mandateHash: mandateHash(s.signedMandate.mandate), owner, badgeActive: true, rulesMatch: true, stop: "active", key: "unlocked" });
    expect(Date.parse(d.lastPaid)).toBeGreaterThan(0);
    // Time only: no amounts, orders, shops or transactions.
    expect(Object.keys(d).sort()).toEqual(["agentName", "badgeActive", "key", "lastPaid", "links", "mandateHash", "network", "owner", "rulesMatch", "stop"]);
    expect(JSON.stringify(d)).not.toMatch(/ord_1|4300000|abab/);

    // A badge publishing other rules, then a badge that cannot be read: mismatch is false, unread is null.
    const fresh = () => new OwnerConsole(
      { agentName: "Kit", network: "test", decimals: 6, mandate: s!.signedMandate, ledger: () => s!.kitLedger, credentialStatus: async () => "unverifiable", badgeStatus: () => badge() },
    );
    badge = async () => ({ active: true, mandateHash: "00".repeat(32) });
    expect(await fresh().publicSeal()).toMatchObject({ badgeActive: true, rulesMatch: false, stop: "unverifiable" });
    badge = async () => { throw new Error("node down"); };
    expect(await fresh().publicSeal()).toMatchObject({ badgeActive: null, rulesMatch: null });
  });

  it("signs in with the wallet, then reads and acts with the session and its token", async () => {
    const { url, owner, prover, stopped } = await page();
    const ch = await (await fetch(`${url}/api/signin/challenge`, json({ account: owner }))).json();
    const res = await fetch(`${url}/api/signin`, json({ id: ch.id, signature: await prover.sign(ch.message) }));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const cookie = setCookie.split(";")[0];
    const { csrf } = await res.json();

    expect((await (await fetch(`${url}/api/state`, { headers: { cookie } })).json()).agentName).toBe("Kit");
    expect((await (await fetch(`${url}/api/session`, { headers: { cookie } })).json()).csrf).toBe(csrf);
    // A write needs the token too: a cross-site form can carry the cookie at most, never the header.
    expect((await fetch(`${url}/api/stop`, json({}, cookie))).status).toBe(403);
    expect((await fetch(`${url}/api/stop`, json({}, cookie, { "x-signet-owner": csrf, origin: "https://evil.example" }))).status).toBe(403);
    expect((await fetch(`${url}/api/stop`, json({}, cookie, { "x-signet-owner": csrf }))).status).toBe(200);
    expect(stopped()).toBe(1);

    await fetch(`${url}/api/signout`, json({}, cookie));
    expect((await fetch(`${url}/api/state`, { headers: { cookie } })).status).toBe(401);
  });

  it("does not let another account in", async () => {
    const { url } = await page();
    const stranger = s!.world.createAccount("human").address;
    expect((await fetch(`${url}/api/signin/challenge`, json({ account: stranger }))).status).toBe(403);
  });
});

describe("owner page without sign-in is for this machine only", () => {
  let s: Scenario | undefined;
  let c: OwnerConsole | undefined;
  afterEach(() => (c?.close(), s?.close()));

  const statusWithHost = (url: string, host: string) =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(url);
      request({ host: u.hostname, port: u.port, path: "/api/state", headers: { host } }, (r) => (r.resume(), resolve(r.statusCode!))).on("error", reject).end();
    });

  it("refuses requests addressed to any other host (a proxy, or DNS rebinding)", async () => {
    s = await buildMockScenario({});
    c = new OwnerConsole({ agentName: "Kit", network: "test", decimals: 6, mandate: s.signedMandate, ledger: () => s!.kitLedger, credentialStatus: async () => "active" });
    const url = await c.start(0);
    expect(await statusWithHost(url, new URL(url).host)).toBe(200);
    expect(await statusWithHost(url, "localhost")).toBe(200);
    expect(await statusWithHost(url, "owner.arnen.ai")).toBe(403);
    expect(await statusWithHost(url, "attacker.example:4040")).toBe(403);
  });

  it("will not listen beyond loopback without sign-in", async () => {
    s = await buildMockScenario({});
    c = new OwnerConsole({ agentName: "Kit", network: "test", decimals: 6, mandate: s.signedMandate, ledger: () => s!.kitLedger, credentialStatus: async () => "active" });
    await expect(c.start(0, "0.0.0.0")).rejects.toThrow(/without wallet sign-in/);
  });
});

describe("merchant console behind wallet sign-in", () => {
  let s: Scenario | undefined;
  let m: MerchantConsole | undefined;
  afterEach(() => (m?.close(), s?.close()));

  it("shows nothing until one of the shop's accounts signs in; buyers' receipt lookups stay public", async () => {
    s = await buildMockScenario({});
    const shopAccount = s.world.createAccount("business").address;
    const signIn = new WalletSignIn({ site: "http://127.0.0.1", purpose: "FreshMart's merchant console", accounts: () => [shopAccount], verifier: s.world.verifier() });
    m = new MerchantConsole({ name: "FreshMart", badge: s.shopBadge, network: "test", decimals: 6, asset: "USDR", ledger: () => s!.merchantLedger }, { signIn });
    const url = await m.start(0);
    const html = await (await fetch(url)).text();
    expect(html).toContain("Sign in with the shop's Concordium account");
    for (const x of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) expect(() => new Function(x[1])).not.toThrow();
    expect((await fetch(`${url}/api/state`)).status).toBe(401);
    expect((await fetch(`${url}/receipts/ord_none`)).status).toBe(404); // public route: answers, no sign-in

    const post = (p: string, body: unknown) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post("/api/signin/challenge", { account: s.signedMandate.mandate.owner })).status).toBe(403);
    const ch = await (await post("/api/signin/challenge", { account: shopAccount })).json();
    const res = await post("/api/signin", { id: ch.id, signature: await s.world.prover(shopAccount).sign(ch.message) });
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    expect((await (await fetch(`${url}/api/state`, { headers: { cookie } })).json()).merchant.name).toBe("FreshMart");
  });

  it("will not listen beyond loopback without sign-in", async () => {
    s = await buildMockScenario({});
    m = new MerchantConsole({ name: "FreshMart", badge: s.shopBadge, network: "test", decimals: 6, asset: "USDR", ledger: () => s!.merchantLedger });
    await expect(m.start(0, "0.0.0.0")).rejects.toThrow(/without wallet sign-in/);
  });
});

describe("public console URLs", () => {
  it("must be https, and name the origin the wallet message shows", () => {
    expect(() => publicSignIn("http://owner.arnen.ai", "x")).toThrow(/https/);
    expect(publicSignIn(undefined, "x")).toBeUndefined();
    const make = publicSignIn("https://owner.arnen.ai/some/path", "Kit's owner page")!;
    expect(make(() => [], () => ({ verify: async () => false })).site).toBe("https://owner.arnen.ai");
  });
});
