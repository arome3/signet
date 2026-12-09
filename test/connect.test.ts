import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mockApp, type SignetApp } from "../src/app/app.js";
import { AgentTokens } from "../src/owner/agent-access.js";
import { OwnerConsole, type OwnerBackend } from "../src/owner/console.js";
import type { ShoppingToolbox } from "../src/agent/toolbox.js";

/** Another app (Claude Code, Cursor...) shopping through the owner's agent over MCP, with a token from the page. */
describe("connected agents over MCP", () => {
  let app: SignetApp | undefined;
  afterEach(() => app?.close());

  const page = async (a: SignetApp) => {
    const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(a.url)).text())![1];
    const post = (p: string, body: unknown = {}) => fetch(a.url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { post, state: async () => (await (await fetch(a.url + "/api/state")).json()) as Record<string, any> };
  };
  const connect = async (a: SignetApp, bearer: string) => {
    const c = new Client({ name: "test-app", version: "1.0.0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(a.url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
    return c;
  };
  const body = (r: any) => JSON.parse(r.content[0].text);

  it("a connected app finds and buys under the owner's rules, shows on the page, and loses access when revoked", async () => {
    app = await mockApp(0);
    const p = await page(app);
    // No token, no tools.
    expect((await fetch(app.url + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    await expect(connect(app, "sgn_" + "x".repeat(43))).rejects.toThrow();
    // Only the owner can create one; it is shown once.
    expect((await fetch(app.url + "/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: '{"label":"x"}' })).status).not.toBe(200);
    const made = (await (await p.post("/api/agents", { label: "Claude Code on my laptop" })).json()) as { id: string; token: string };
    expect(made.token).toMatch(/^sgn_/);
    const st = await p.state();
    expect(st.connected).toEqual([expect.objectContaining({ id: made.id, label: "Claude Code on my laptop" })]);
    expect(JSON.stringify(st)).not.toContain(made.token);

    const c = await connect(app, made.token);
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(["buy", "check_delivery", "check_merchant", "find_offers", "my_limits"]);
    const offers = body(await c.callTool({ name: "find_offers", arguments: { query: "sourdough" } })) as { handle: string; title: string; source: string }[];
    const bread = offers.find((o) => o.source === "signed directory" && /sourdough/i.test(o.title))!;
    expect(bread).toBeTruthy();
    const bought = body(await c.callTool({ name: "buy", arguments: { items: [{ handle: bread.handle, qty: 1 }] } }));
    expect(bought[0].outcome).toBe("paid");
    const after = await p.state();
    expect(after.progress.via).toBe("Claude Code on my laptop");
    expect(after.progress.result).toMatch(/^Paid /);
    expect(after.connected[0].calls).toBeGreaterThan(0);
    // The asking app is kept in the agent's own log, so the order says who asked after the run is over.
    expect(after.orders.find((o: any) => o.status === "paid")?.askedBy).toBe("Claude Code on my laptop");

    // Revoked: the next request is refused.
    expect((await p.post(`/api/agents/${made.id}/revoke`)).status).toBe(200);
    await expect(c.callTool({ name: "my_limits", arguments: {} })).rejects.toThrow();
    await c.close();
  });

  it("works when the backend is filled in after the page exists (as the live app does)", async () => {
    const backend = { agentName: "Moss", network: "test", decimals: 6, tasks: [] } as unknown as OwnerBackend;
    const con = new OwnerConsole(backend);
    const url = await con.start(0);
    try {
      Object.assign(backend, { connect: { toolbox: () => ({}) as ShoppingToolbox } });
      const token = /let TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(url)).text())![1];
      const r = await fetch(url + "/api/agents", { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: '{"label":"Claude Code"}' });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { token: string }).token).toMatch(/^sgn_/);
    } finally {
      con.close();
    }
  });

  it("stores only a hash of each token, and checks the header strictly", () => {
    const t = new AgentTokens();
    const { token, info } = t.create("Cursor");
    expect(t.check(`Bearer ${token}`)?.id).toBe(info.id);
    expect(t.check(token)).toBeUndefined();
    expect(t.check(`Bearer ${token}x`)).toBeUndefined();
    expect(() => t.create("!")).toThrow();
    expect(JSON.stringify(t.list())).not.toContain(token);
  });
});
