import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONCORDIUM_BADGE_EXTENSION, cardBadgeIssues } from "../src/core/a2a.js";
import { loadConfig } from "../src/concordium/config.js";
import { ConcordiumRegistry } from "../src/concordium/registry.js";

/**
 * Found on 23 Nov 2026: FreshMart's pinned card still named its old payment account after the badge's
 * agentWallet moved on chain. The card hash matched (the owner did publish those bytes); the claims did not.
 */
const G = "4221332d34e1694168c2a0c0b3fd0f27";
const BADGE = "JyP9TtQC3HCNrTYR3sc2T";
const OWNER = "OwnerAccount";
const WALLET = "PayAccount";
const card = (params: Record<string, unknown>) => ({
  name: "Shop",
  capabilities: { extensions: [{ uri: CONCORDIUM_BADGE_EXTENSION, params: { tokenAddress: `ccd:${G}/cis-2:${BADGE}`, owner: { account: `ccd:${G}:${OWNER}` }, agentWallet: `ccd:${G}:${WALLET}`, ...params } }] },
});
const chain = { badge: BADGE, owner: OWNER, agentWallet: WALLET, caip2: `ccd:${G}` };

describe("an Agent Card must say what the chain says", () => {
  it("accepts a card whose badge, owner, wallet and network match the chain", () => {
    expect(cardBadgeIssues(card({}), chain)).toEqual([]);
    expect(cardBadgeIssues(card({ agentWallet: undefined }), { ...chain, agentWallet: undefined })).toEqual([]);
  });
  it("refuses a stale wallet, either way round (the FreshMart case)", () => {
    expect(cardBadgeIssues(card({ agentWallet: `ccd:${G}:OldAccount` }), chain)).toEqual(["card_wallet_mismatch"]);
    expect(cardBadgeIssues(card({ agentWallet: undefined }), chain)).toEqual(["card_wallet_mismatch"]);
    expect(cardBadgeIssues(card({}), { ...chain, agentWallet: undefined })).toEqual(["card_wallet_mismatch"]);
  });
  it("refuses another owner, another badge, or another network", () => {
    expect(cardBadgeIssues(card({ owner: { account: `ccd:${G}:Someone` } }), chain)).toEqual(["card_owner_mismatch"]);
    expect(cardBadgeIssues(card({ tokenAddress: `ccd:${G}/cis-2:OtherBadge` }), chain)).toEqual(["card_badge_mismatch"]);
    expect(cardBadgeIssues(card({}), { ...chain, caip2: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" })).toEqual(["card_other_network"]);
    expect(cardBadgeIssues(card({}), { ...chain, owner: undefined })).toEqual(["card_owner_mismatch"]);
  });
  it("refuses a card it cannot check", () => {
    expect(cardBadgeIssues({ name: "no extensions" }, chain)).toEqual(["card_no_badge_extension"]);
    expect(cardBadgeIssues(null, chain)).toEqual(["card_no_badge_extension"]);
  });
});

describe("the hosted-registry path checks the card bytes itself", () => {
  afterEach(() => vi.unstubAllGlobals());
  const cfg = loadConfig({ SIGNET_NETWORK: "testnet" });
  const grpc = { getAccountInfo: async () => Promise.reject(new Error("offline")) } as any;
  const serve = (cardJson: string, hash = createHash("sha256").update(cardJson).digest("hex"), cardStatus = 200) =>
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      if (url === "https://cards.example/shop.json") return new Response(cardJson, { status: cardStatus });
      const name = JSON.parse(init?.body ?? "{}").params?.name;
      const data = name === "agent_by_token_address" ? { status: "Active", owner_account: OWNER, agent_wallet: WALLET, agent_uri: "https://cards.example/shop.json", metadata_hash_hex: hash, token_id_u64: 0 } : undefined;
      return new Response(JSON.stringify(data ? { jsonrpc: "2.0", id: 1, result: { structuredContent: data } } : { jsonrpc: "2.0", id: 1, error: { message: "no" } }));
    });

  it("verified only when the hash and the claims both hold", async () => {
    const good = JSON.stringify(card({}));
    serve(good);
    expect(await new ConcordiumRegistry(cfg, grpc, 0).check(BADGE)).toMatchObject({ verified: true, cardHashMatches: true, issues: [] });
  });
  it("a pinned but stale card is refused", async () => {
    serve(JSON.stringify(card({ agentWallet: `ccd:${G}:OldAccount` })));
    expect(await new ConcordiumRegistry(cfg, grpc, 0).check(BADGE)).toMatchObject({ verified: false, cardHashMatches: true, issues: ["card_wallet_mismatch"] });
  });
  it("a card host that does not answer is 'unreachable' (try again), not a tampered card", async () => {
    serve("rate limited", undefined, 429);
    expect(await new ConcordiumRegistry(cfg, grpc, 0).check(BADGE)).toMatchObject({ verified: false, cardHashMatches: false, issues: ["registry_unreachable"] });
  });
  it("bytes that do not hash to the on-chain value are refused", async () => {
    serve(JSON.stringify(card({})), "00".repeat(32));
    expect(await new ConcordiumRegistry(cfg, grpc, 0).check(BADGE)).toMatchObject({ verified: false, cardHashMatches: false, issues: ["card_hash_mismatch"] });
  });
});
