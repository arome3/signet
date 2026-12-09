import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BuyResult, ShoppingToolbox } from "../agent/toolbox.js";
import { reasonList } from "./words.js";

/**
 * Connected agents: any MCP client (Claude Code, Claude Desktop, Cursor, a company bot) that the owner lets
 * shop through their Signet agent. The owner creates one token per app on the owner page and can revoke it.
 *
 * A token lets an app ASK; it never widens what can be paid. Every purchase goes through the same buyer,
 * signed mandate, merchant checks, approvals and Stop as the agent's own, and shows on the owner page.
 * Only a SHA-256 of each token is stored; the token itself is shown once. No valid token, no tools.
 */
export interface AgentTokenInfo {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt?: string;
  calls: number;
}

interface Stored extends AgentTokenInfo {
  hash: string;
}

const sha = (s: string) => createHash("sha256").update(s).digest();

export class AgentTokens {
  private items: Stored[] = [];

  /** `file`: where the hashes live (keep it out of git); omitted, tokens live only in memory (tests, offline demo). */
  constructor(private readonly file?: string) {
    if (file && existsSync(file)) this.items = (JSON.parse(readFileSync(file, "utf8")) as { tokens?: Stored[] }).tokens ?? [];
  }

  private save() {
    if (this.file) writeFileSync(this.file, JSON.stringify({ tokens: this.items }, null, 2) + "\n", { mode: 0o600 });
  }

  list(): AgentTokenInfo[] {
    return this.items.map(({ hash: _h, ...rest }) => rest);
  }

  create(label: string): { info: AgentTokenInfo; token: string } {
    const clean = label.replace(/[^\p{L}\p{N} .,'()&-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (clean.length < 2) throw new Error("Name the app in 2 to 40 characters.");
    if (this.items.length >= 20) throw new Error("At most 20 connected apps; revoke one first.");
    const token = "sgn_" + randomBytes(32).toString("base64url");
    const item: Stored = { id: randomBytes(6).toString("hex"), label: clean, createdAt: new Date().toISOString(), calls: 0, hash: sha(token).toString("hex") };
    this.items.push(item);
    this.save();
    const { hash: _h, ...info } = item;
    return { info, token };
  }

  revoke(id: string): boolean {
    const n = this.items.length;
    this.items = this.items.filter((t) => t.id !== id);
    if (this.items.length === n) return false;
    this.save();
    return true;
  }

  /** The app behind an `Authorization: Bearer` header, or undefined (fail closed). Counts the call. */
  check(header: string | undefined): AgentTokenInfo | undefined {
    const m = /^Bearer (sgn_[A-Za-z0-9_-]{20,})$/.exec(header ?? "");
    if (!m) return undefined;
    const h = sha(m[1]);
    const hit = this.items.find((t) => timingSafeEqual(Buffer.from(t.hash, "hex"), h));
    if (!hit) return undefined;
    hit.lastUsedAt = new Date().toISOString();
    hit.calls++;
    this.save();
    const { hash: _h, ...info } = hit;
    return info;
  }
}

/** One sentence for the owner page about what a purchase came to. */
export function buySummary(results: BuyResult[]): string {
  if (!results.length) return "Nothing was bought.";
  return results
    .map((r) => {
      const what = r.items.map((i) => `${i.qty} × ${i.title}`).join(", ");
      return r.outcome === "paid"
        ? `Paid ${r.paid ?? ""} to ${r.shop} for ${what}${r.ownerApproved ? ", after you approved it" : ""}.`.replace("Paid  to", "Paid")
        : `Refused ${what} at ${r.shop}: ${reasonList(r.reasons ?? []) || "it did not pass Signet's checks"}.`;
    })
    .join(" ");
}

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });

/**
 * The MCP server one connected app talks to, for one request (stateless Streamable HTTP). `toolbox` is kept
 * per app by the caller so offer handles from find_offers still work in a later buy. `buy` runs through the
 * owner page (one purchase at a time, shown live, approvals on the page).
 */
export function connectedAgentServer(opts: {
  agentName: string;
  toolbox: ShoppingToolbox;
  buy: (items: { handle: string; qty: number }[]) => Promise<BuyResult[] | { error: string }>;
}): McpServer {
  const { agentName: A, toolbox: tb } = opts;
  const server = new McpServer(
    { name: "signet", version: "1.0.0" },
    {
      instructions:
        `Signet: pay for things on the owner's behalf through ${A}, their Signet agent on Concordium. ` +
        `Find offers in the signed merchant directory, then buy by handle. Prices, payee and payment come from the merchant's signed offer, never from you. ` +
        `The owner's signed rules (limits, blocked categories) are checked on every purchase; anything over them waits for the owner's approval in their wallet. ` +
        `If Signet refuses, report the reasons to the user; do not look for a way around them. After buying, check_delivery.`,
    },
  );
  server.registerTool(
    "find_offers",
    { description: "Search the signed merchant directory for offers. Returns handles to buy with, with shop and price.", inputSchema: { query: z.string().min(1).max(200) }, annotations: { readOnlyHint: true } },
    async ({ query }) => json(tb.findOffers(query)),
  );
  server.registerTool(
    "check_merchant",
    { description: "Whether the shop behind an offer handle is in the signed directory (the full checks run when buying).", inputSchema: { handle: z.string().min(1).max(40) }, annotations: { readOnlyHint: true } },
    async ({ handle }) => json(tb.checkMerchant(handle)),
  );
  server.registerTool(
    "my_limits",
    { description: `The owner's spending rules for ${A}, and what is left today.`, inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => json(tb.myLimits()),
  );
  server.registerTool(
    "buy",
    {
      description:
        "Buy offers by handle (from find_offers). Pays from the agent's wallet under the owner's signed rules; " +
        "if the rules need the owner, this waits (up to 10 minutes) for their approval in their wallet. One purchase at a time.",
      inputSchema: { items: z.array(z.object({ handle: z.string().min(1).max(40), qty: z.number().int().min(1).max(20) })).min(1).max(10) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ items }) => {
      const r = await opts.buy(items);
      return "error" in r ? { ...json(r), isError: true } : json(r);
    },
  );
  server.registerTool(
    "check_delivery",
    {
      description: "After buying: check the merchant's signed delivery note for a paid order; anything missing becomes a refund request the owner approves.",
      inputSchema: { order_id: z.string().min(1).max(80) },
    },
    async ({ order_id }) => json(await tb.checkDelivery(order_id)),
  );
  return server;
}
