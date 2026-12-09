import { afterEach, describe, expect, it } from "vitest";
import { mockApp, type SignetApp } from "../src/app/app.js";
import { money, reasonList, reasonWords } from "../src/owner/words.js";
import { jwkThumbprint } from "../src/core/httpsig.js";

/** The one app, driven the way an owner drives it: tasks, approval cards, Stop, all over the page's API. */
describe("the one app (offline)", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());

  type State = { approvals: { id: string; kind: string; card?: { kind: string; amount?: string } }[]; activity: { text: string }[]; busy: boolean; credentialState: string; orders: { status: string }[] };
  const client = async (a: SignetApp) => {
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(a.url)).text())![1];
    const post = (p: string, body: unknown = {}) => fetch(a.url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body) });
    const state = async () => (await (await fetch(a.url + "/api/state")).json()) as State;
    const until = async (ok: (s: State) => boolean, ms = 8000) => {
      const end = Date.now() + ms;
      for (;;) {
        const s = await state();
        if (ok(s)) return s;
        if (Date.now() > end) throw new Error("timed out: " + JSON.stringify(s.activity.slice(0, 3)));
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    return { post, state, until };
  };

  it("a task over the limit waits for the owner's card, then pays", async () => {
    app = await mockApp(0);
    const c = await client(app);
    expect((await c.post("/api/tasks/eggs7")).status).toBe(200);
    const s = await c.until((x) => x.approvals.length === 1);
    expect(s.approvals[0]).toMatchObject({ kind: "confirm", card: { kind: "payment", amount: "22400000" } });
    expect(s.activity[0].text).toBe("Waiting for you: FreshMart, 22.40 USDR.");
    expect((await c.post(`/api/approvals/${s.approvals[0].id}`, { approved: true })).status).toBe(200);
    const done = await c.until((x) => !x.busy);
    expect(done.activity[0].text).toBe("Paid 22.40 USDR. Delivered as promised.");
    expect(done.approvals).toHaveLength(0);
  });

  it("a short delivery becomes a refund card; approving it refunds", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/short");
    const s = await c.until((x) => x.approvals.some((a) => a.card?.kind === "refund"));
    await c.post(`/api/approvals/${s.approvals[0].id}`, { approved: true });
    const done = await c.until((x) => !x.busy);
    expect(done.activity[0].text).toBe("Paid 6.40 USDR. Delivery was short; the merchant refunded 3.20 USDR.");
    expect(done.orders[0].status).toBe("refunded");
  });

  it("pay on delivery: FarmBox's money is held, and Kit pays only for the box that arrived; no card to answer", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/pod");
    const done = await c.until((x) => !x.busy && x.activity.length > 0);
    expect(done.approvals).toEqual([]);
    expect(done.activity[0].text).toBe("Held 12.80 USDR in a lock. Part of the order arrived: paid 6.40 USDR from the hold, 6.40 USDR back.");
    expect(done.orders[0]).toMatchObject({ status: "paid", hold: { held: "12800000", captured: "6400000", released: "6400000" } });
  });

  it("declining a card means no payment", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/eggs7");
    const s = await c.until((x) => x.approvals.length === 1);
    await c.post(`/api/approvals/${s.approvals[0].id}`, { approved: false });
    const done = await c.until((x) => !x.busy);
    expect(done.activity[0].text).toMatch(/^Refused/);
  });

  it("blocked categories are refused without asking; after Stop every task is refused", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/cigarettes");
    expect((await c.until((x) => !x.busy && x.activity.length > 1)).activity[0].text).toBe("Refused: tobacco, which you blocked.");
    await c.post("/api/stop");
    expect((await c.state()).credentialState).toBe("revoked");
    await c.post("/api/tasks/groceries");
    expect((await c.until((x) => !x.busy && x.activity[0].text.startsWith("Refused"))).activity[0].text).toBe("Refused: you pressed Stop.");
  });

  it("one task at a time; tasks and answers need the page token", async () => {
    app = await mockApp(0);
    const c = await client(app);
    expect((await fetch(app.url + "/api/tasks/groceries", { method: "POST" })).status).toBe(403);
    await c.post("/api/tasks/eggs7");
    expect((await c.post("/api/tasks/groceries")).status).toBe(409);
    const s = await c.until((x) => x.approvals.length === 1);
    expect((await fetch(`${app.url}/api/approvals/${s.approvals[0].id}`, { method: "POST" })).status).toBe(403);
  });

  it("agent to agent, metered: Kit holds up to 5 comparisons, uses 2, pays PriceCheck only for those", async () => {
    app = await mockApp(0);
    const c = await client(app);
    await c.post("/api/tasks/compare");
    const done = await c.until((x) => !x.busy && x.activity.length > 1);
    expect(done.activity[0].text).toBe("Held 0.25 USDR for up to 5 comparisons; used 2, each signed by PriceCheck; paid 0.10 USDR, 0.15 USDR back.");
  });

  it("the page's script is valid JavaScript", async () => {
    app = await mockApp(0);
    const html = await (await fetch(app.url)).text();
    const js = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(js)).not.toThrow();
  });
});

describe("owner wording", () => {
  it("money always shows two decimals; reasons read as words", () => {
    expect(money("22400000", 6, "USDR")).toBe("22.40 USDR");
    expect(money(3_200_000n, 6, "CCD")).toBe("3.20 CCD");
    expect(money("5", 6, "CCD")).toBe("0.000005 CCD");
    expect(reasonWords("category_blocked:tobacco")).toBe("tobacco, which you blocked");
    expect(reasonList(["merchant_not_verified", "merchant_not_business", "merchant_not_business"])).toBe("the merchant is not a verified business");
    expect(reasonWords("some_new_code")).toBe("some new code");
  });
});

describe("the app's agent key directory", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());

  it("serves Kit's Web Bot Auth key directory, signed for this host", async () => {
    app = await mockApp(0);
    const kit = app.backend.mandate.mandate;
    const r = await fetch(app.url + "/agents/" + encodeURIComponent(kit.agent));
    expect(r.headers.get("content-type")).toMatch(/^application\/http-message-signatures-directory\+json/);
    expect(r.headers.get("signature-input")).toMatch(/tag="http-message-signatures-directory"/);
    expect(((await r.json()) as { keys: { kid: string }[] }).keys[0].kid).toBe(jwkThumbprint(kit.credential!.holderKey));
    expect((await fetch(app.url + "/.well-known/http-message-signatures-directory")).status).toBe(200);
    expect((await fetch(app.url + "/agents/SOMEONE-ELSE")).status).toBe(404);
  });
});

describe("the app shows every feature (offline)", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());
  const run = async (id: string) => {
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(app!.url)).text())![1];
    await fetch(app!.url + "/api/tasks/" + id, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: "{}" });
    for (let i = 0; i < 200; i++) {
      const s = (await (await fetch(app!.url + "/api/state")).json()) as { busy: boolean; activity: { text: string }[] };
      if (!s.busy && s.activity.length > 1) return s;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("timed out");
  };

  it("bargains at MarketStall: paid less than asked, never below its floor", async () => {
    app = await mockApp(0);
    const s = await run("bargain");
    const paid = Number(/paid ([\d.]+) USDR/.exec(s.activity[0].text)?.[1]);
    expect(s.activity[0].text).toMatch(/^MarketStall asked 16.00 USDR; Moss bargained/);
    expect(paid < 16 && paid >= 14.4).toBe(true);
  });

  it("hires Scout with a slice reserved on chain; Scout's purchase shows in the owner's one budget", async () => {
    app = await mockApp(0);
    const s = (await run("hire")) as unknown as { activity: { text: string }[]; orders: { status: string; delegated?: number }[] };
    expect(s.activity[0].text).toBe("Moss hired Scout: 15.00 USDR a day, groceries only, set aside from your 50 on chain. Scout paid 5.00 USDR for 2 loaves, inside its slice.");
    expect(s.orders[0]).toMatchObject({ status: "paid", delegated: 1 });
    // Ada's day: the 15 set aside for Scout counts (Scout's 5.00 is inside it), so 35.00 is left for Kit.
    expect((s as unknown as { today: { reserved?: string; remaining: string } }).today).toMatchObject({ reserved: "15000000", remaining: "35000000" });
  });

  it("the external (EVM-key) agent pays under Ada's mandate", async () => {
    app = await mockApp(0);
    const s = await run("external");
    expect(s.activity[0].text).toMatch(/^Ada's external agent \(an Ethereum key bound to her account in CIS-8\) paid 2.50 USDR for bread/);
    // Its order is on the owner's page, labelled, from the external agent's own log; its evidence opens there too.
    const orders = (s as unknown as { orders: { orderId: string; status: string; by?: string }[] }).orders;
    const ext = orders.find((o) => o.by === "your external agent");
    expect(ext).toMatchObject({ status: "paid" });
    expect((await fetch(`${app.url}/evidence/${ext!.orderId}`)).status).toBe(200);
    const page = await (await fetch(app.url)).text();
    // The page names the buyer in the order's line and on its receipt ("Your external agent bought …").
    expect(page).toContain('o.by ? esc(o.by) + ", under its own rules"');
  });
});
