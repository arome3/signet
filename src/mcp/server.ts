/**
 * Signet as an MCP server: give any MCP-capable agent (Claude, Cursor, LangGraph, OpenAI Agents)
 * a wallet that only pays verified counterparties, inside its owner's mandate, with an audit trail.
 *
 *   SIGNET_MODE=mock (default): starts a local FreshMart on the mock chain, so it works offline.
 *   SIGNET_MODE=live          : Concordium testnet, configured from .env.
 *
 * Claude Desktop config:
 *   { "mcpServers": { "signet": { "command": "npx", "args": ["tsx", "/path/to/signet/src/mcp/server.ts"] } } }
 *
 * Hosted (Streamable HTTP): SIGNET_MCP_HTTP=<port> SIGNET_MCP_TOKEN=<secret> serves POST /mcp on loopback
 * (SIGNET_MCP_HOST to change), every request needing "Authorization: Bearer <secret>". The limits are not
 * enforced by this server alone: merchants and the chain check every payment again.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { anchorPending, type AnchorSink } from "../core/anchor.js";
import type { AuditLedger } from "../core/ledger.js";
import { formatAmount } from "../core/mandate.js";
import { accountabilityReport } from "../core/report.js";
import type { SignetBuyer } from "../buyer/agent.js";
import type { SignedMandate } from "../core/mandate.js";
import { buildEvidencePack, evidenceMarkdown } from "../core/evidence.js";
import { buildDisputeFile } from "../core/dispute.js";
import { money, reasonWords } from "../owner/words.js";
import type { AccountProver } from "../core/types.js";

const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
process.chdir(fileURLToPath(new URL("../..", import.meta.url)));
const mode = process.env.SIGNET_MODE ?? "mock";

let buyer: SignetBuyer;
let ledger: AuditLedger;
let sink: AnchorSink;
let badge: string;
let defaultMerchant: string | undefined;
let mandate: SignedMandate;
let prover: AccountProver;

if (mode === "live") {
  const { liveBuyer } = await import("../live.js");
  const b = liveBuyer();
  ({ buyer, ledger, badge, mandate, prover } = b);
  sink = b.anchorSink;
  defaultMerchant = process.env.MERCHANT_URL;
} else {
  const { buildMockScenario } = await import("../../demo/scenario.js");
  // In mock mode consent is simulated: approve up to 100 USDR. Live mode asks the real owner.
  const s = await buildMockScenario({ approve: (r) => r.amount <= 100_000_000n, credential: true, spendProof: true, clearing: {}, witness: true, trackRecords: true });
  buyer = s.kit;
  ledger = s.kitLedger;
  badge = s.kitBadge;
  mandate = s.signedMandate;
  prover = s.world.prover(s.kitAccount.address);
  sink = s.world.anchorSink(s.kitAccount.address);
  defaultMerchant = s.shopUrl;
}

const server = new McpServer({ name: "signet", version: "0.2.0" });
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

server.registerTool(
  "signet_buy",
  {
    description:
      "Buy items from a merchant agent. Signet verifies the merchant's Verified-by-Concordium badge, checks the owner's mandate, asks the owner for consent when needed, proves this agent's badge (and owner age if required) and pays in a stablecoin with sponsored fees. Returns the receipt or the reason it refused.",
    inputSchema: {
      items: z.array(z.object({ sku: z.string(), qty: z.number().int().positive() })).min(1),
      merchant_url: z.string().url().optional().describe("Merchant base URL; defaults to the configured merchant"),
    },
  },
  async ({ items, merchant_url }) => {
    const url = merchant_url ?? defaultMerchant;
    if (!url) return text("No merchant_url given and none configured.");
    const o = await buyer.purchase(url, items);
    if (o.status === "paid") {
      return text(`Paid ${formatAmount(o.receipt.paid, 6, o.receipt.asset)} for order ${o.receipt.orderId}. tx ${o.receipt.txHash}${o.receipt.explorer ? ` (${o.receipt.explorer})` : ""}. Mandate: ${o.evaluation.reasons.join(", ")}${o.consent ? `; owner consent ${o.consent.approved ? "given" : "refused"} via ${o.consent.method}` : ""}.`);
    }
    return text(`Refused at ${o.stage}: ${o.reasons.join(", ")}.`);
  },
);

server.registerTool("signet_catalog", { description: "List what the merchant sells (from /.well-known/signet).", inputSchema: { merchant_url: z.string().url().optional() } }, async ({ merchant_url }) => {
  const url = merchant_url ?? defaultMerchant;
  if (!url) return text("No merchant configured.");
  const r = await fetch(new URL("/.well-known/signet", url));
  return text(JSON.stringify(await r.json(), null, 2));
});

server.registerTool("signet_status", { description: "This agent's badge, mandate hash and spend so far today.", inputSchema: {} }, async () =>
  text(`Agent ${badge}\nMandate ${buyer.mandateHash}\nSpent today ${formatAmount(buyer.spentToday(), 6, "USDR")}`),
);

server.registerTool("signet_audit", { description: "Verify the hash chain and return the accountability record (EU AI Act Art. 12 style).", inputSchema: {} }, async () =>
  text(accountabilityReport(ledger, `Accountability record for ${badge}`)),
);

server.registerTool(
  "signet_limits",
  { description: "The owner's limits for this agent and what is left today (per payment, per day, hard cap, hourly count, blocked categories).", inputSchema: {} },
  async () => {
    // This agent's own authority: a sub-agent's is narrower than the owner's mandate.
    const a = buyer.authority();
    const m = a.mandate;
    const spent = a.spentToday + a.reservedToday;
    const left = BigInt(m.dailyLimit) > spent ? BigInt(m.dailyLimit) - spent : 0n;
    return text(
      [
        `Per payment ${money(m.perPaymentLimit, 6, m.asset)}; per day ${money(m.dailyLimit, 6, m.asset)} (${money(left, 6, m.asset)} left today); never more than ${money(m.hardLimit, 6, m.asset)}.`,
        m.maxPaymentsPerHour ? `Up to ${m.maxPaymentsPerHour} payments an hour without asking the owner (${a.paymentsLastHour} so far).` : "",
        m.blockedCategories.length ? `Never buys: ${m.blockedCategories.join(", ")}.` : "",
        "Anything over these limits is asked of the owner, who approves in their own wallet. Merchants and the chain re-check every payment.",
      ].filter(Boolean).join("\n"),
    );
  },
);

server.registerTool(
  "signet_check_merchant",
  { description: "Before buying: who is this merchant? Its badge, and its signed track record (orders, complaints, disputes lost) pinned to its witnessed log.", inputSchema: { merchant_url: z.string().url().optional() } },
  async ({ merchant_url }) => {
    const url = merchant_url ?? defaultMerchant;
    if (!url) return text("No merchant configured.");
    const info = (await (await fetch(new URL("/.well-known/signet", url))).json()) as { merchant?: string; badge?: string };
    const tr = await fetch(new URL("/.well-known/signet/track-record", url)).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
    const rec = (tr as { record?: { ordersPaid: number; complaints: number; disputes: number; arbiterForBuyer: number; pinnedTo?: { witnessed: boolean } } } | undefined)?.record;
    return text(
      [
        `${info.merchant ?? "Unknown merchant"} (badge ${info.badge ?? "none"}).`,
        rec ? `Track record: ${rec.ordersPaid} orders, ${rec.complaints} complaints, ${rec.disputes} disputes, ${rec.arbiterForBuyer} lost to the arbiter${rec.pinnedTo?.witnessed ? ", pinned to its witnessed log" : ", not pinned"}.` : "No track record published.",
        "signet_buy verifies the badge, the merchant directory, its company proof and signed offers itself before paying.",
      ].join("\n"),
    );
  },
);

server.registerTool(
  "signet_check_delivery",
  { description: "After an order: check the merchant's signed delivery note against what was ordered; if something is missing, ask the owner to approve a refund request.", inputSchema: { order_id: z.string() } },
  async ({ order_id }) => {
    const d = await buyer.settleDelivery(order_id);
    if (d.status === "delivered") return text("Delivered as promised.");
    if (d.status === "no_delivery_note") return text("The merchant has not given a signed delivery note for this order (yet).");
    if (d.status === "refunded") return text(`Short delivery (${d.failed.join(", ")}); the merchant refunded ${money(d.refund ?? "0", 6, mandate.mandate.asset)}.`);
    return text(`${d.status.replace(/_/g, " ")}${d.failed.length ? `: ${d.failed.join(", ")}` : ""}${d.reasons ? ` (${d.reasons.map(reasonWords).join(", ")})` : ""}.`);
  },
);

server.registerTool(
  "signet_use",
  { description: "Metered order (paid per use, x402 upto on a lock): use one unit of its cap and get the merchant's answer, signed for this call. Nothing is paid per call; close the session to pay for what was used.", inputSchema: { order_id: z.string() } },
  async ({ order_id }) => {
    const u = await buyer.use(order_id);
    return text(u.ok ? JSON.stringify({ call: u.n, content: u.content }, null, 2) : `Not served: ${u.reasons.map(reasonWords).join(", ")}.`);
  },
);

server.registerTool(
  "signet_close_session",
  { description: "Close a metered session: the merchant signs how many units were used, and this agent pays exactly that from its hold; the rest comes back.", inputSchema: { order_id: z.string() } },
  async ({ order_id }) => {
    const d = await buyer.closeSession(order_id);
    if (d.status === "paid_on_delivery" && d.capture)
      return text(`Paid ${money(d.capture.captured, 6, mandate.mandate.asset)} for what was used${d.capture.released && d.capture.released !== "0" ? `; ${money(d.capture.released, 6, mandate.mandate.asset)} back` : ""}.`);
    return text(`${d.status.replace(/_/g, " ")}${d.reasons ? ` (${d.reasons.map(reasonWords).join(", ")})` : ""}.`);
  },
);

server.registerTool(
  "signet_evidence",
  { description: "The evidence pack for one order: who authorised it, every decision with its reason, what moved, how to verify it (EU AI Act Art. 12, 14, 26).", inputSchema: { order_id: z.string() } },
  async ({ order_id }) => text(evidenceMarkdown(buildEvidencePack(ledger, order_id, { mandate }))),
);

server.registerTool(
  "signet_dispute_file",
  { description: "The signed, portable dispute file for one order (JSON), verifiable by anyone in the public verifier.", inputSchema: { order_id: z.string() } },
  async ({ order_id }) => text(JSON.stringify(await buildDisputeFile(ledger, order_id, { side: "agent", badge, mandate, signer: prover }), null, 2)),
);

server.registerTool(
  "signet_delegate",
  {
    description:
      "Hand a sub-agent a slice of this agent's authority (if the owner allowed delegation): a signed delegation link with limits that can only be narrower than this agent's. The sub-agent sends it with its payments; merchants verify the chain and count one budget.",
    inputSchema: {
      sub_agent_badge: z.string().min(5),
      holder_key: z.string().regex(/^[0-9a-f]{64}$/).describe("The sub-agent's Ed25519 holder public key (hex)"),
      spend_from: z.object({ nonce: z.string().regex(/^\d+$/), height: z.string().regex(/^\d+$/) }).describe("The sub-agent account's next nonce and last finalized height now"),
      per_payment: z.string().regex(/^\d+$/).describe("Atomic units"),
      per_day: z.string().regex(/^\d+$/),
      hard: z.string().regex(/^\d+$/),
      allowed_categories: z.array(z.string()).default([]),
      merchants: z.array(z.string()).default([]),
      valid_until: z.string().datetime(),
    },
  },
  async (a) => {
    const m = mandate.mandate;
    const r = await buyer.delegate({
      delegate: a.sub_agent_badge,
      holderKey: a.holder_key,
      perPaymentLimit: a.per_payment,
      dailyLimit: a.per_day,
      hardLimit: a.hard,
      allowedCategories: a.allowed_categories,
      blockedCategories: m.blockedCategories,
      consentCategories: m.consentCategories,
      merchants: a.merchants,
      maxDepth: 0,
      spendFrom: a.spend_from,
      validUntil: a.valid_until,
    });
    return text(r.issues.length ? `Refused: ${r.issues.join(", ")}.` : JSON.stringify(r.chain, null, 2));
  },
);

server.registerTool("signet_anchor", { description: "Commit all unanchored log entries to Concordium (RegisterData) and return the transaction.", inputSchema: {} }, async () => {
  const a = await anchorPending(ledger, sink, badge);
  return text(a ? `Anchored entries ${a.anchor.from}-${a.anchor.to - 1}, root ${a.anchor.root}, tx ${a.receipt.txHash} ${a.receipt.explorerUrl ?? ""}` : "Nothing new to anchor.");
});

if (process.env.SIGNET_MCP_HTTP) {
  // Hosted mode: Streamable HTTP, stateless, behind a bearer token (fail closed without one).
  const token = process.env.SIGNET_MCP_TOKEN;
  if (!token || token.length < 24) throw new Error("SIGNET_MCP_HTTP needs SIGNET_MCP_TOKEN (at least 24 characters)");
  const express = (await import("express")).default;
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.post("/mcp", async (req, res) => {
    if (req.get("authorization") !== `Bearer ${token}`) return res.status(401).json({ error: "unauthorized" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const host = process.env.SIGNET_MCP_HOST ?? "127.0.0.1";
  const port = Number(process.env.SIGNET_MCP_HTTP);
  app.listen(port, host, () => console.error(`Signet MCP (Streamable HTTP) on http://${host}:${port}/mcp`));
} else {
  await server.connect(new StdioServerTransport());
}
