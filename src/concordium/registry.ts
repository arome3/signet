import { AccountAddress, tokenAddressFromBase58, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { createHash } from "node:crypto";
import { cardBytesIssues } from "../core/a2a.js";
import { noteTrouble } from "../core/health.js";
import type { AgentRegistry, BadgeVerdict, OwnerKind } from "../core/types.js";
import type { LiveConfig } from "./config.js";

/**
 * Resolves badges against Concordium's CIS-8004 Agent Registry through the hosted Agent Registry
 * MCP server (stateless JSON-RPC over Streamable HTTP), then classifies the owner account by the
 * identity provider that issued its credential:
 *   - agent IdP (Agent IDP)      -> "agent"    (an agent account with selectively revealed owner attributes)
 *   - business IdP (Global FinReg) -> "business"
 *   - any other IdP              -> "human"
 *
 * Field names follow the hosted server's responses (owner_account, agent_wallet, agent_uri,
 * status, token_id_u64). Results are cached briefly; registry state changes are rare.
 */
export class ConcordiumRegistry implements AgentRegistry {
  private rpcId = 0;
  private cache = new Map<string, { at: number; v: BadgeVerdict }>();
  private idpKinds?: Map<number, OwnerKind>;

  constructor(
    private readonly cfg: LiveConfig,
    private readonly grpc: ConcordiumGRPCClient,
    private readonly ttlMs = 30_000,
  ) {}

  async check(badge: string): Promise<BadgeVerdict> {
    const hit = this.cache.get(badge);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const v = await this.resolve(badge);
    // A failed read is not an answer: never keep it, so the next check asks again.
    if (!v.issues.includes("registry_unreachable")) this.cache.set(badge, { at: Date.now(), v });
    return v;
  }

  private async resolve(badge: string): Promise<BadgeVerdict> {
    const base: BadgeVerdict = { badge, network: this.cfg.caip2, found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: [] };
    // Only the trusted registry instance counts; decided locally, before any network call.
    const contractIssue = badgeContractIssue(badge, this.cfg.registryContract);
    if (contractIssue) return { ...base, issues: [contractIssue] };
    const rec = await this.tool("agent_by_token_address", { token_address: badge, network: this.cfg.network });
    if (rec.unreachable) return { ...base, issues: ["registry_unreachable", (rec.error ?? "").slice(0, 160)] };
    if (rec.error || !rec.data || typeof rec.data !== "object") return { ...base, issues: ["not_registered", ...(rec.error ? [rec.error.slice(0, 160)] : [])] };
    const d = rec.data as Record<string, any>;
    const v: BadgeVerdict = {
      ...base,
      found: true,
      active: d.status === "Active",
      owner: d.owner_account ?? undefined,
      agentWallet: d.agent_wallet ?? undefined,
      agentUri: d.agent_uri ?? undefined,
    };
    if (!v.active) v.issues.push(`status_${d.status ?? "unknown"}`);
    const tokenId = d.token_id_u64 ?? d.token_id;

    let cardIssues: string[] = [];
    if (!v.agentUri) v.issues.push("no_agent_card");
    else {
      // Fetch the card ourselves and hash it against the on-chain hash (the hosted verify_agent_card returns
      // only a preview of the bytes), then check what the card claims against the chain record.
      // A card host that does not answer (429, 5xx, timeout) is not a tampered card: say "unreachable" (not
      // cached, so the next check asks again), and keep "mismatch" for bytes that really differ.
      let unreachable = false;
      try {
        const res = await fetch(v.agentUri, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { unreachable: true });
        const bytes = new Uint8Array(await res.arrayBuffer());
        const want = typeof d.metadata_hash_hex === "string" ? d.metadata_hash_hex.toLowerCase() : undefined;
        v.cardHashMatches = !!want && createHash("sha256").update(bytes).digest("hex") === want;
        if (v.cardHashMatches) cardIssues = cardBytesIssues(bytes, { badge, owner: v.owner, agentWallet: v.agentWallet, caip2: this.cfg.caip2 });
      } catch (e) {
        v.cardHashMatches = false;
        unreachable = true;
        noteTrouble("registry", `agent card: ${String((e as Error).message ?? e).slice(0, 60)}`);
      }
      if (unreachable) v.issues.push("registry_unreachable");
      else if (!v.cardHashMatches) v.issues.push("card_hash_mismatch");
      v.issues.push(...cardIssues);
    }
    if (tokenId !== undefined) {
      const meta = await this.tool("get_metadata", { token_id: String(tokenId), key: "signet.mandate", network: this.cfg.network });
      if (meta.unreachable) v.issues.push("registry_unreachable");
      else if (!meta.error) v.mandateHash = mandateFromMetadata(meta.data);
    }
    if (v.owner) {
      const ip = await this.identityProviderOf(v.owner);
      v.identityProvider = ip;
      v.ownerKind = ip === undefined ? "unknown" : await this.kindOf(ip);
    }
    v.verified = v.found && v.active && v.cardHashMatches && cardIssues.length === 0;
    return v;
  }

  async identityProviderOf(account: string): Promise<number | undefined> {
    try {
      const info = await this.grpc.getAccountInfo(AccountAddress.fromBase58(account));
      const cred = (info.accountCredentials as Record<string, any>)["0"];
      return cred?.value?.contents?.ipIdentity;
    } catch {
      return undefined;
    }
  }

  private async kindOf(ip: number): Promise<OwnerKind> {
    if (this.cfg.agentIdps.includes(ip)) return "agent";
    if (this.cfg.businessIdps.includes(ip)) return "business";
    if (!this.idpKinds) {
      this.idpKinds = new Map();
      try {
        for await (const idp of this.grpc.getIdentityProviders()) {
          const name = `${idp.ipDescription.name} ${idp.ipDescription.description}`.toLowerCase();
          this.idpKinds.set(idp.ipIdentity, /agent/.test(name) ? "agent" : /finreg|business|company|lei|kyb/.test(name) ? "business" : "human");
        }
      } catch {
        /* fall through to human */
      }
    }
    return this.idpKinds.get(ip) ?? "human";
  }

  private tool(name: string, args: Record<string, unknown>) {
    return registryTool(this.cfg.registryMcpUrl, name, args, ++this.rpcId);
  }
}

/**
 * A badge is a CIS-2 token address: Base58Check of (contract index, subindex, token id). Returns an
 * issue unless it decodes and names exactly the trusted CIS-8004 contract.
 */
export function badgeContractIssue(badge: string, trusted: { index: bigint; subindex: bigint }): string | undefined {
  let t;
  try {
    t = tokenAddressFromBase58(badge);
  } catch {
    return "badge_malformed";
  }
  return BigInt(t.contract.index) === trusted.index && BigInt(t.contract.subindex) === trusted.subindex ? undefined : "untrusted_registry_contract";
}

/** Calls one tool on the hosted Agent Registry MCP server (stateless JSON-RPC over Streamable HTTP). */
export async function registryTool(url: string, name: string, args: Record<string, unknown>, id = 1, waitMs = 1500): Promise<{ data?: unknown; error?: string; unreachable?: boolean }> {
  // The hosted server limits requests per IP: a refused or failed call is retried twice, then reported as
  // "unreachable" (a refusal, but an honest one), never as "not registered".
  for (let attempt = 1; ; attempt++) {
    const r = await registryToolOnce(url, name, args, id);
    if (r.unreachable && attempt >= 3) noteTrouble("registry", `${name}: ${(r.error ?? "unreachable").slice(0, 80)}`);
    if (!r.unreachable || attempt >= 3) return r;
    await new Promise((ok) => setTimeout(ok, waitMs * 2 ** (attempt - 1)));
  }
}

const BUSY = /\b(429|502|503|504)\b|rate.?limit|too many requests|timed? ?out|unavailable|ECONNRESET|ECONNREFUSED|fetch failed/i;

async function registryToolOnce(url: string, name: string, args: Record<string, unknown>, id: number): Promise<{ data?: unknown; error?: string; unreachable?: boolean }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 429 || res.status >= 500) return { error: `HTTP ${res.status}`, unreachable: true };
    let body = await res.text();
    if (body.startsWith("event:") || body.startsWith("data:")) body = body.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim() ?? body;
    const msg = JSON.parse(body);
    if (msg.error) {
      const error = String(msg.error.message ?? JSON.stringify(msg.error));
      return { error, unreachable: BUSY.test(error) || undefined };
    }
    const text = msg.result?.content?.[0]?.text ?? "";
    if (msg.result?.isError) return { error: text, unreachable: BUSY.test(text) || undefined };
    if (msg.result?.structuredContent) return { data: msg.result.structuredContent };
    try {
      return { data: JSON.parse(text) };
    } catch {
      return { data: text };
    }
  } catch (e) {
    return { error: (e as Error).message, unreachable: true };
  }
}

/**
 * Extracts the mandate hash from a get_metadata result. Signet writes the 64-character hex hash as
 * UTF-8 text; the server returns it as hex and (when valid UTF-8) as text, under field names this
 * accepts in several forms. Anything that is not a 64-hex hash reads as "not published".
 */
export function mandateFromMetadata(data: unknown): string | undefined {
  const isHash = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/i.test(x);
  const d = data as Record<string, unknown> | string | null | undefined;
  if (!d) return undefined;
  const candidates: unknown[] = typeof d === "string" ? [d] : [d.text, d.value_text, d.value_utf8, d.utf8, d.value, d.value_hex, d.hex];
  for (const c of candidates) {
    if (isHash(c) && c.length === 64) {
      // 64 hex chars is either the hash as text, or 32 raw bytes as hex; both are the hash.
      return c.toLowerCase();
    }
    if (typeof c === "string" && /^[0-9a-f]{128}$/i.test(c)) {
      const text = Buffer.from(c, "hex").toString("utf8");
      if (isHash(text)) return text.toLowerCase();
    }
  }
  return undefined;
}
