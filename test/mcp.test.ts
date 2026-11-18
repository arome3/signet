import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/** The hosted MCP server (Streamable HTTP, mock mode), driven by the MCP SDK's own client. */
const PORT = 4890 + Math.floor(Math.random() * 100);
const TOKEN = "t".repeat(32);
let proc: ChildProcess;

async function connect(token = TOKEN) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

describe("Signet MCP server, hosted", () => {
  beforeAll(async () => {
    proc = spawn("npx", ["tsx", "src/mcp/server.ts"], { env: { ...process.env, SIGNET_MODE: "mock", SIGNET_MCP_HTTP: String(PORT), SIGNET_MCP_TOKEN: TOKEN }, stdio: ["ignore", "ignore", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("server did not start")), 40_000);
      proc.stderr!.on("data", (d) => String(d).includes("Streamable HTTP") && (clearTimeout(t), resolve()));
    });
  }, 45_000);
  afterAll(() => proc?.kill());

  it("refuses without the token", async () => {
    await expect(connect("wrong")).rejects.toThrow();
  });

  it("lists the tools and runs a purchase, a delivery check, limits and a dispute file", async () => {
    const c = await connect();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["signet_buy", "signet_limits", "signet_check_merchant", "signet_check_delivery", "signet_use", "signet_close_session", "signet_evidence", "signet_dispute_file", "signet_delegate"]));
    expect(textOf(await c.callTool({ name: "signet_limits", arguments: {} }))).toMatch(/^Per payment 20\.00 USDR/);
    expect(textOf(await c.callTool({ name: "signet_check_merchant", arguments: {} }))).toMatch(/^FreshMart/);
    const bought = textOf(await c.callTool({ name: "signet_buy", arguments: { items: [{ sku: "bread", qty: 1 }] } }));
    expect(bought).toMatch(/^Paid 2\.5 USDR for order (ord_[0-9a-f]+)/);
    const orderId = /order (ord_[0-9a-f]+)/.exec(bought)![1];
    expect(textOf(await c.callTool({ name: "signet_check_delivery", arguments: { order_id: orderId } }))).toBe("Delivered as promised.");
    const file = JSON.parse(textOf(await c.callTool({ name: "signet_dispute_file", arguments: { order_id: orderId } })));
    expect(file).toMatchObject({ v: 1, kind: "signet-dispute-file", orderId });
    await c.close();
  }, 30_000);
});
