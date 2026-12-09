import { afterEach, describe, expect, it } from "vitest";
import { adaMandate, buildMockScenario, SHORT_DELIVERY_STEP, type Scenario } from "../demo/scenario.js";
import { markdownToHtml, OwnerConsole } from "../src/owner/console.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";

describe("owner page", () => {
  let s: Scenario;
  let c: OwnerConsole | undefined;
  afterEach(() => {
    c?.close();
    s?.close();
  });

  const consoleFor = (sc: Scenario) => {
    const ref = sc.signedMandate.mandate.credential!;
    const reader = sc.world.credentialReader();
    return new OwnerConsole({
      agentName: "Kit",
      network: "test",
      decimals: 6,
      mandate: sc.signedMandate,
      ledger: () => sc.kitLedger,
      credentialStatus: async () => (await reader.status(ref.registry, ref.holderKey)) ?? "unverifiable",
      stop: async () => (sc.stopKit(), undefined),
      resume: async () => (sc.restoreKit(), undefined),
    });
  };

  it("summarises the day from the agent's ledger: paid, blocked, refunded", async () => {
    s = await buildMockScenario({ credential: true, clearing: { shortDeliver: ["eggs"] } });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "cigarettes", qty: 1 }])).status).toBe("denied");
    expect((await SHORT_DELIVERY_STEP.run(s)).status).toBe("refunded");
    const snap = ownerSnapshot(s.kitLedger.all, s.signedMandate);
    const statuses = snap.orders.map((o) => o.status).sort();
    expect(statuses).toEqual(["paid", "refunded", "refused"]);
    expect(snap.orders.find((o) => o.status === "refused")!.reasons).toContain("category_blocked:tobacco");
    const refunded = snap.orders.find((o) => o.status === "refunded")!;
    expect(refunded.refund?.tx).toBeTruthy();
    expect(refunded.merchant.verified).toBe(true);
    expect(BigInt(snap.today.spent)).toBe(2_500_000n + 6_400_000n);
    expect(BigInt(snap.today.refunded)).toBe(3_200_000n);
    expect(BigInt(snap.today.remaining)).toBe(50_000_000n - (8_900_000n - 3_200_000n));
    // The rules panel: the largest single payment today, and spending since the log began (the hard limit's view).
    expect(BigInt(snap.today.largest)).toBe(6_400_000n);
    expect(snap.lifetime).toEqual({ spent: "8900000", refunded: "3200000" });
  });

  it("shows the owner what each order bought, from the agent's private order record", async () => {
    s = await buildMockScenario({ credential: true });
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 2 }])).status).toBe("paid");
    c = consoleFor(s);
    const state = await c.state();
    expect(state.orders[0].items?.map((l) => [l.qty, typeof l.name, /^\d+$/.test(l.unitPrice)])).toEqual([
      [1, "string", true],
      [2, "string", true],
    ]);
    // Erased (right to erasure): the order stays, its lines are gone.
    const req = s.kitLedger.all.find((e) => e.type === "request")!;
    s.kitLedger.forget(req.seq);
    expect((await c.state()).orders[0].items).toBeUndefined();
  });

  it("an approval says which task led to it and when no answer means no", async () => {
    s = await buildMockScenario({ credential: true });
    let page!: OwnerConsole;
    page = new OwnerConsole({
      agentName: "Kit",
      network: "test",
      decimals: 6,
      mandate: s.signedMandate,
      ledger: () => s.kitLedger,
      credentialStatus: async () => "active",
      tasks: [{ id: "eggs7", label: "Buy 7 boxes of eggs" }],
      runTask: async () => ((await page.confirm({ title: "Approve", text: "t", card: { kind: "payment", merchant: "FreshMart", amount: "22400000", asset: "USDR", summary: "7x Eggs", reasons: ["per_payment_limit_exceeded"] } })) ? "paid" : "declined"),
    });
    c = page;
    const url = await page.start(0);
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
    expect((await fetch(`${url}/api/tasks/eggs7`, { method: "POST", headers: { "x-signet-owner": token } })).status).toBe(200);
    const [a] = (await page.state()).approvals;
    expect(a.asked?.label).toBe("Buy 7 boxes of eggs");
    expect(Date.parse(a.expiresAt) - Date.parse(a.at)).toBe(10 * 60_000);
  });

  it("asks the agent in the owner's words: one run at a time, narration shown, cancellable, off without a model", async () => {
    s = await buildMockScenario({ credential: true });
    let release!: () => void;
    let sawAbort = false;
    c = new OwnerConsole({
      agentName: "Kit",
      network: "test",
      decimals: 6,
      mandate: s.signedMandate,
      ledger: () => s.kitLedger,
      credentialStatus: async () => "active",
      tasks: [{ id: "groceries", label: "Buy bread and milk" }],
      runTask: async () => "done",
      ask: async (text, { onText, abort }) => {
        onText(`Looking for: ${text}`);
        abort.signal.addEventListener("abort", () => ((sawAbort = true), release()));
        await new Promise<void>((r) => (release = r));
        return sawAbort ? "Cancelled before buying anything." : "Bought it.";
      },
    });
    const url = await c.start(0);
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
    const post = (p: string, body?: unknown) => fetch(`${url}${p}`, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    expect((await fetch(`${url}/api/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"bread"}' })).status).not.toBe(200);
    expect((await post("/api/ask", { text: "x" })).status).toBe(400);
    expect((await post("/api/ask", { text: "two loaves of sourdough" })).status).toBe(200);
    // One run at a time: a task or a second ask waits.
    expect((await post("/api/tasks/groceries")).status).toBe(409);
    expect((await post("/api/ask", { text: "milk" })).status).toBe(409);
    const busy = await c.state();
    expect(busy.canAsk).toBe(true);
    expect(busy.progress?.taskId).toBe("ask");
    expect(busy.progress?.said).toBe("Looking for: two loaves of sourdough");
    expect((await post("/api/ask/cancel")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    const after = await c.state();
    expect(sawAbort).toBe(true);
    expect(after.progress?.ended).toBeTruthy();
    expect(after.progress?.result).toBe("Cancelled before buying anything.");
    expect((await post("/api/ask/cancel")).status).toBe(409);
    c.close();
    // No model on the server: the page offers tasks only.
    c = consoleFor(s);
    const u2 = await c.start(0);
    const t2 = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(u2)).text())![1];
    expect((await c.state()).canAsk).toBe(false);
    expect((await fetch(`${u2}/api/ask`, { method: "POST", headers: { "x-signet-owner": t2, "content-type": "application/json" }, body: '{"text":"bread please"}' })).status).toBe(404);
  });

  it("Stop needs the page's token, then every merchant refuses the agent until Resume", async () => {
    s = await buildMockScenario({ credential: true });
    c = consoleFor(s);
    const url = await c.start(0);
    // A cross-site request cannot carry the token: refused, nothing revoked.
    expect((await fetch(`${url}/api/stop`, { method: "POST" })).status).toBe(403);
    expect((await (await fetch(`${url}/api/state`)).json()).credentialState).toBe("active");
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
    const post = (p: string) => fetch(`${url}${p}`, { method: "POST", headers: { "x-signet-owner": token } });
    expect((await post("/api/stop")).status).toBe(200);
    expect((await (await fetch(`${url}/api/state`)).json()).credentialState).toBe("revoked");
    const refused = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(refused.status).toBe("denied");
    expect((refused as { reasons: string[] }).reasons).toContain("credential_revoked");
    const state = await (await fetch(`${url}/api/state`)).json();
    expect(state.standalone[0].reasons).toContain("credential_revoked");
    expect((await post("/api/resume")).status).toBe(200);
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
  });

  it("serves an evidence pack per order, and 404 for unknown orders", async () => {
    s = await buildMockScenario({ credential: true });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    c = consoleFor(s);
    const url = await c.start(0);
    const id = o.status === "paid" ? o.receipt.orderId : "";
    const page = await (await fetch(`${url}/evidence/${id}`)).text();
    expect(page).toContain("<h2>Who authorised it</h2>");
    expect(page).toContain("<table>");
    expect((await fetch(`${url}/evidence/ord_nope`)).status).toBe(404);
  });

  it("lets the page reach the WalletConnect relay for ID App approvals, and nothing else new", async () => {
    s = await buildMockScenario({ credential: true });
    c = consoleFor(s);
    const url = await c.start(0);
    const r = await fetch(url);
    const csp = r.headers.get("content-security-policy")!;
    const connect = /connect-src ([^;]+)/.exec(csp)![1].trim().split(/\s+/);
    expect(connect).toEqual(["'self'", "wss://relay.walletconnect.org", "wss://relay.walletconnect.com", "https://verify.walletconnect.org", "https://verify.walletconnect.com", "https://pulse.walletconnect.org"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/\*|http:/);
    // The ID App button is offered only when the page's helper says it can reach the ID App.
    expect(await r.text()).toContain("window.signetWallet && window.signetWallet.idApp");
  });

  it("escapes everything in rendered evidence", () => {
    const html = markdownToHtml('# A <script>alert(1)</script>\n- **b** `c<d>`\n| x | y |\n|---|---|\n| <i> | 2 |');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<i>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>b</strong>");
  });
});

describe("owner page: Stop signed in the wallet", () => {
  it("plans and settles through the wallet routes, behind the page token", async () => {
    const calls: string[] = [];
    const c = new OwnerConsole({
      agentName: "Kit", network: "test", decimals: 6, mandate: { mandate: adaMandate("AGENT", "OWNER") } as never, ledger: () => ({ all: [] }) as never,
      credentialStatus: async () => "active",
      walletTx: {
        plan: async (k) => (calls.push(`plan:${k}`), { kind: k, sender: "OWNER", contract: { index: "1", subindex: "0" }, receiveName: "credential_registry.revokeCredentialIssuer", parameters: {}, schema: "", energy: "10000" }),
        settle: async (k, tx) => (calls.push(`settle:${k}:${tx.slice(0, 4)}`), tx),
      },
    });
    const url = await c.start(0);
    try {
      expect((await fetch(`${url}/api/wallet-tx/stop/plan`, { method: "POST" })).status).toBe(403);
      const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
      const post = (p: string, body: unknown = {}) => fetch(url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(await (await post("/api/wallet-tx/stop/plan")).json()).toMatchObject({ kind: "stop", sender: "OWNER" });
      expect((await post("/api/wallet-tx/stop/settle", { tx: "ab".repeat(32) })).status).toBe(200);
      expect((await post("/api/wallet-tx/nonsense/plan")).status).toBe(404);
      expect(calls).toEqual(["plan:stop", "settle:stop:abab"]);
      const state = await (await fetch(`${url}/api/state`)).json();
      expect(state.activity[0].text).toBe("You stopped the agent everywhere, signed in your wallet.");
    } finally {
      c.close();
    }
  });
});

describe("owner page: where the agent's key is", () => {
  const page = (agentKey?: () => Promise<never>) =>
    new OwnerConsole({ agentName: "Kit", network: "test", decimals: 6, mandate: { mandate: adaMandate("AGENT", "OWNER") } as never, ledger: () => ({ all: [] }) as never, credentialStatus: async () => "active", agentKey });

  it("shows a locked ccd-signer key with its unlock command, and nothing when the backend does not say", async () => {
    const locked = await page(async () => ({ holder: "ccd-signer", state: "locked", unlockCommand: "ccd-config-manager service signer unlock --instance ab12" }) as never).state();
    expect(locked.agentKey).toEqual({ holder: "ccd-signer", state: "locked", unlockCommand: "ccd-config-manager service signer unlock --instance ab12" });
    expect((await page().state()).agentKey).toBeUndefined();
  });

  it("the page's own scripts parse (they are built inside a template string, where quoting slips are easy)", async () => {
    const c = page(async () => ({ holder: "ccd-signer", state: "locked", unlockCommand: "x" }) as never);
    const url = await c.start(0);
    try {
      const scripts = [...(await (await fetch(url)).text()).matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
      expect(scripts.length).toBeGreaterThan(0);
      for (const s of scripts) expect(() => new Function(s)).not.toThrow();
    } finally {
      c.close();
    }
  });

  it("a signer that cannot be asked reads as unknown, not unlocked", async () => {
    expect((await page(async () => Promise.reject(new Error("signer gone"))).state()).agentKey).toEqual({ holder: "ccd-signer", state: "unknown" });
  });
});
