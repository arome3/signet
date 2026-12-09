import { buildMockScenario, CATALOG, FARM_BOX, MARKET_STALL, METERED_DATA_AGENT, USDR, type Scenario } from "../../demo/scenario.js";
import { fetchReceiptProof, SignetBuyer } from "../buyer/agent.js";
import { generateHolderKey } from "../core/credential.js";
import { money } from "../owner/words.js";
import { buildDisputeFile } from "../core/dispute.js";
import { OwnerConsole, type OwnerBackend } from "../owner/console.js";
import { checkOwnIdentity, MerchantConsole } from "../seller/console.js";
import { MOCK_IDP } from "../mock/world.js";
import { previewTask, quotedTasks, runTask, TASKS } from "./tasks.js";
import { WalletSignIn } from "../core/signin.js";
import type { AccountVerifier } from "../core/types.js";
import { listenMerchant } from "../seller/merchant.js";
import { ShoppingToolbox } from "../agent/toolbox.js";

/** The merchant console's port: MERCHANT_CONSOLE_PORT, else the owner page's port + 1 (4041); 0 stays 0 (tests). */
const merchantPort = (ownerPort: number) => Number(process.env.MERCHANT_CONSOLE_PORT ?? (ownerPort ? ownerPort + 1 : 0));

/**
 * Signet as one app: the merchant, the agent and the owner page together. The owner gives the agent a
 * task on the page; anything outside the mandate comes back to the page as an approval card, answered in
 * the owner's wallet (live) or on the page (offline, where the mock wallet then makes the proof).
 */
export interface SignetApp {
  console: OwnerConsole;
  backend: OwnerBackend;
  url: string;
  /** The merchant console (FreshMart's side): sales, orders, receipts, complaints. */
  merchant: { console: MerchantConsole; url: string };
  /** Live only: the parts a scripted end-to-end run needs to anchor ledgers and verify receipts on chain. */
  live?: { kit: Awaited<ReturnType<typeof import("../live.js").liveBuyer>>; shop: ReturnType<typeof import("../live.js").liveMerchant>; merchantUrl: string };
  close(): void;
}

/**
 * Kit hires Scout, a sub-agent, with a slice of Ada's authority: 15 a day, groceries only, 10 a payment.
 * Kit signs the link and reserves the slice on chain from its own account (core/delegation.ts). Scout writes
 * to the same log as Kit, so the owner page shows its purchases in Ada's one budget. Hired once.
 */
const scouts = new WeakMap<Scenario, SignetBuyer>();
async function hireScout(s: Scenario): Promise<string> {
  let scout = scouts.get(s);
  let hired = "";
  if (!scout) {
    const acct = s.world.createAccount("agent", { dob: "1995-04-12" });
    const badge = s.world.registerAgent(s.ada.address, { agentWallet: acct.address });
    s.world.mint(acct.address, "USDR", USDR(40));
    const key = generateHolderKey();
    const root = s.signedMandate.mandate;
    const r = await s.kit.delegate({
      delegate: badge, holderKey: key.publicKey, perPaymentLimit: USDR(10).toString(), dailyLimit: USDR(15).toString(), hardLimit: USDR(20).toString(),
      allowedCategories: ["groceries"], blockedCategories: root.blockedCategories, consentCategories: root.consentCategories, merchants: [], maxDepth: 0,
      spendFrom: { nonce: s.world.nextNonce(acct.address).toString(), height: s.world.height.toString() }, validUntil: root.validUntil,
    });
    if (r.issues.length) return `Moss could not hire a sub-agent: ${r.issues.join(", ")}.`;
    // Scout asks Ada the same way Kit does (her wallet, on the owner page).
    const kitCfg = (s.kit as unknown as { cfg: { consent: ConstructorParameters<typeof SignetBuyer>[0]["consent"] } }).cfg;
    scout = new SignetBuyer({
      badge, mandate: s.signedMandate, prover: s.world.prover(acct.address), attributes: s.world.attributeProver(acct.address),
      rail: s.world.rail(acct.address), registry: s.world.registry(), verifier: s.world.verifier(),
      consent: kitCfg.consent, ledger: s.kitLedger, directory: s.directoryCfg,
      credential: { reader: s.world.credentialReader(), holderPrivateKey: key.privateKey }, spendReader: s.world.spendReader(),
      delegation: { chain: r.chain, ancestorSpendProofs: async () => [(await s.kit.ownSpendProof())!] },
    });
    scouts.set(s, scout);
    hired = "Moss hired Scout: 15.00 USDR a day, groceries only, set aside from your 50 on chain. ";
  }
  const o = await scout.purchase(s.shopUrl, [{ sku: "bread", qty: 2 }]);
  return hired + (o.status === "paid" ? `Scout paid ${money(o.receipt.paid, 6, o.receipt.asset)} for 2 loaves, inside its slice.` : `Scout was refused: ${o.reasons.join(", ")}.`);
}

/** Offline: a mock Concordium; every flow works without keys or a network. */
/**
 * The owner page's "ask Moss in your own words": on when the server has model credentials (ANTHROPIC_API_KEY,
 * or SIGNET_ASK=1 for another credential the Agent SDK resolves); SIGNET_ASK=0 turns it off. The key is never
 * read here, only whether one is set.
 */
const askOn = () => process.env.SIGNET_ASK !== "0" && (Boolean(process.env.ANTHROPIC_API_KEY) || process.env.SIGNET_ASK === "1");

/** Moss's model with Signet's shopping tools only, on one request; what it costs is capped per request. */
async function askMoss(toolbox: () => Promise<import("../agent/toolbox.js").ShoppingToolbox>, text: string, opts: { onText: (s: string) => void; abort: AbortController }): Promise<string> {
  const { runClaudeAgent } = await import("../agent/claude.js");
  const run = await runClaudeAgent(await toolbox(), `The owner asks: ${text}`, {
    onText: opts.onText,
    abort: opts.abort,
    maxTurns: 12,
    maxBudgetUsd: Number(process.env.SIGNET_ASK_BUDGET_USD ?? 1),
  });
  // The summary is shown as the run's result: plain text, its line breaks kept so a list stays a list.
  const plain = run.summary
    .replace(/[*#`_]+/g, "")
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return plain.length > 900 ? plain.slice(0, 897) + "…" : plain || "Done.";
}

export async function mockApp(port = 4040): Promise<SignetApp> {
  let page!: OwnerConsole;
  const short: string[] = [];
  const s = await buildMockScenario({
    walletProofs: true,
    credential: true,
    spendProof: true,
    signedOffers: true,
    clearing: { shortDeliver: short, bond: true },
    extraShops: [METERED_DATA_AGENT, { ...FARM_BOX, payOnDelivery: { short: () => short } }, MARKET_STALL],
    // Kit bargains where a shop takes counter-offers (MarketStall); FreshMart's prices are fixed.
    negotiation: { openingBps: 8500 },
    // Ada lets Kit hire one level of sub-agents; and an external (EVM-key) agent works for her too.
    mandate: { maxDelegationDepth: 1 },
    externalAgent: {},
    witness: true,
    trackRecords: true,
    // Ada answers on the owner page; when she approves, her (mock) wallet makes the proof.
    ownerWallet: (inner) => ({ present: async (req, d) => ((await page.confirm(d)) ? inner.present(req, d) : undefined) }),
  });
  const ref = s.signedMandate.mandate.credential!;
  const reader = s.world.credentialReader();
  const backend: OwnerBackend = {
    agentName: "Moss",
    network: "Offline demo · mock Concordium",
    decimals: 6,
    mandate: s.signedMandate,
    ledger: () => s.kitLedger,
    otherAgents: s.base ? () => [{ label: "your external agent", mandate: s.base!.signedMandate, ledger: s.base!.ledger }] : undefined,
    credentialStatus: async () => (await reader.status(ref.registry, ref.holderKey)) ?? "unverifiable",
    agentKeySeed: () => s.credential?.holder.privateKey,
    badgeStatus: async () => s.world.registry().check(s.signedMandate.mandate.agent).then((v) => ({ active: v.verified, mandateHash: v.mandateHash })),
    agentWallet: async () => ({ address: s.kitAccount.address, asset: "USDR", balance: s.world.balance(s.kitAccount.address, "USDR").toString() }),
    previewTask: (id: string) => previewTask(s.kit, id, CATALOG, { badge: s.shopBadge, name: "FreshMart" }),
    ask: askOn()
      ? (text, opts) =>
          askMoss(async () => {
            const { ShoppingToolbox } = await import("../agent/toolbox.js");
            return new ShoppingToolbox({ buyer: s.kit, directory: s.directory, web: { pages: [], inbox: [] }, ledger: s.kitLedger, actor: s.kitBadge });
          }, text, opts)
      : undefined,
    // Other apps (Claude Code, Cursor...) shop through Moss over MCP at /mcp with a token from the page.
    connect: { toolbox: () => new ShoppingToolbox({ buyer: s.kit, directory: s.directory, web: { pages: [], inbox: [] }, ledger: s.kitLedger, actor: s.kitBadge }) },
    stop: async () => (s.stopKit(), undefined),
    resume: async () => (s.restoreKit(), undefined),
    tasks: quotedTasks(TASKS, [...CATALOG, ...FARM_BOX.catalog, ...MARKET_STALL.catalog]),
    runTask: (id) =>
      runTask(s.kit, s.shopUrl, id, {
        shortNext: (on) => (on ? short.push("eggs", "vegbox") : short.splice(0)),
        dataAgentUrl: s.extra.pricecheck.url,
        podShopUrl: s.extra.farmbox.url,
        stallUrl: s.extra.stall.url,
        lookalikeUrl: s.fakeUrl,
        hire: () => hireScout(s),
        external: async () => {
          const o = await s.base!.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
          return o.status === "paid"
            ? `Ada's external agent (an Ethereum key bound to her account in CIS-8) paid ${money(o.receipt.paid, 6, o.receipt.asset)} for bread; FreshMart checked the binding on chain.`
            : `Ada's external agent was refused: ${o.reasons.join(", ")}.`;
        },
      }),
    // Signed by Kit's account, with FreshMart's receipt proof (once anchored) and clearing record.
    disputeFile: async (id) => {
      const clearing = await fetch(new URL(`/orders/${encodeURIComponent(id)}/clearing`, s.shopUrl)).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
      const receiptProof = await fetchReceiptProof(s.shopUrl, id).catch(() => undefined);
      return buildDisputeFile(s.kitLedger, id, { side: "agent", badge: s.kitBadge, mandate: s.signedMandate, receiptProof, clearing, signer: s.world.prover(s.kitAccount.address) });
    },
  };
  page = new OwnerConsole(backend);
  const url = await page.start(port);
  const shop = new MerchantConsole({
    name: "FreshMart", badge: s.shopBadge, domain: "freshmart.example", network: backend.network, decimals: 6, asset: "USDR",
    ledger: () => s.merchantLedger,
    view: () => s.shopView(),
    identity: () => checkOwnIdentity(s.shopBadge, s.world.registry(), { proof: s.companyProof, checker: s.world.presentationChecker(), businessIssuers: [MOCK_IDP.business] }),
  });
  const merchant = { console: shop, url: await shop.start(merchantPort(port)) };
  return { console: page, backend, url, merchant, close: () => (page.close(), shop.close(), s.close()) };
}

/**
 * Testnet: FreshMart with live adapters on MERCHANT_PORT, the agent with live adapters, and the owner page
 * as the owner's wallet bridge. Stop and Resume revoke and restore the mandate credential (owner key for
 * now). Needs the same .env as `npm run demo:live`.
 */
/**
 * A console's public https URL turns on wallet sign-in for it (the wallet message names that origin); no URL
 * keeps it on this machine only. Accounts and verifier are read when someone signs in.
 */
export function publicSignIn(url: string | undefined, purpose: string) {
  if (!url) return undefined;
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error(`${url}: a public console must be served over https`);
  return (accounts: () => string[], verifier: () => AccountVerifier) =>
    new WalletSignIn({ site: u.origin, purpose, accounts, verifier: { verify: (a, m, sig) => verifier().verify(a, m, sig) } });
}

export async function liveApp(port = 4040): Promise<SignetApp> {
  process.env.SIGNET_CLEARING ??= "1";
  // The app IS the owner's page: approvals are cards answered in the owner's wallet there, never a
  // terminal prompt (which a server, or a background run, cannot answer).
  process.env.OWNER_APPROVAL = "wallet";
  const { liveBuyer, liveMerchant, unlockAgentKey, externalAgentReady } = await import("../live.js");
  // The owner's external agent (an EVM key bound to the owner in CIS-8), if set up on this machine: FreshMart
  // then accepts external agents, checking the key's binding on chain for every payment.
  const withExternal = externalAgentReady();
  if (withExternal) process.env.SIGNET_EXTERNAL_AGENTS ??= "1";
  const { explorerInstance, explorerTx, loadWalletExport } = await import("../concordium/config.js");
  const { ConcordiumStopSwitch } = await import("../concordium/stop.js");
  const { accountBalance } = await import("../concordium/asset.js");
  let shortNext = false;
  const shop = liveMerchant(CATALOG, {
    deliver: (order) => order.lines.map((l) => ({ sku: l.sku, qty: shortNext && l.sku === "eggs" && l.qty >= 2 ? l.qty - 1 : l.qty })),
  });
  const shopPort = Number(process.env.MERCHANT_PORT ?? 4021);
  const server = await listenMerchant(shop.app, shopPort, "127.0.0.1");
  const merchantUrl = process.env.MERCHANT_URL ?? `http://127.0.0.1:${shopPort}`;
  // FreshMart commits its receipt log to Concordium (one RegisterData from the merchant account) shortly after
  // anything new, so every receipt becomes checkable by anyone, and "Verify publicly" works without a script.
  // SIGNET_ANCHOR_EVERY_MS=0 turns it off.
  const { anchorPending } = await import("../core/anchor.js");
  const anchorEvery = Number(process.env.SIGNET_ANCHOR_EVERY_MS ?? 20_000);
  let anchoring = false;
  const anchorTimer =
    anchorEvery > 0
      ? setInterval(async () => {
          if (anchoring) return;
          anchoring = true;
          try {
            const a = await anchorPending(shop.ledger, shop.anchorSink, shop.badge);
            if (a) console.log(`[signet] ${shop.name} anchored its log, entries ${a.anchor.from} to ${a.anchor.to - 1}: ${a.receipt.txHash}`);
          } catch (e) {
            console.warn(`[signet] ${shop.name} could not anchor its log yet (will retry): ${(e as Error).message}`);
          } finally {
            anchoring = false;
          }
        }, anchorEvery)
      : undefined;
  anchorTimer?.unref();
  // A lookalike FreshMart on this machine only (never public): the agent must refuse it.
  const { lookalikeMerchant } = await import("../live.js");
  const clone = lookalikeMerchant(CATALOG);
  const clonePort = Number(process.env.LOOKALIKE_PORT ?? shopPort + 1);
  const cloneServer = await listenMerchant(clone.app, clonePort, "127.0.0.1");
  const lookalikeUrl = `http://127.0.0.1:${clonePort}`;

  // Live: no data agent runs on testnet yet, so the agent-to-agent task is offered offline only. The external
  // agent's task is offered once its key and mandate are set up (npm run external-agent).
  const offline = ["compare", "pod", "bargain", "hire", ...(withExternal ? [] : ["external"])];
  const backend = { agentName: process.env.AGENT_NAME ?? "Moss", network: "Concordium testnet", decimals: 6, tasks: quotedTasks(TASKS.filter((t) => !offline.includes(t.id)), CATALOG) } as OwnerBackend;
  // Public: OWNER_PAGE_URL (e.g. https://owner.arnen.ai) turns on wallet sign-in; only the mandate's owner gets in.
  const ownerSignIn = publicSignIn(process.env.OWNER_PAGE_URL, `${backend.agentName}'s owner page`);
  const { telegramFromEnv } = await import("../owner/notify.js");
  const page = new OwnerConsole(backend, { signIn: ownerSignIn?.(() => [kit.mandate.mandate.owner], () => kit.verifier), notify: telegramFromEnv(), pageUrl: process.env.OWNER_PAGE_URL });
  const kit = liveBuyer({ wallet: page });
  // The agent's key in ccd-signer: unlocked once, here, before the page takes tasks.
  await unlockAgentKey(kit.agentKey).catch((e) => (server.close(), cloneServer.close(), Promise.reject(e)));
  // The external agent pays from the account named in its CIS-8 registration (signet.payer): Kit's, so it
  // reuses Kit's already-unlocked account and its spending counts in the same budget.
  const ext = withExternal ? liveBuyer({ wallet: page, external: true, agent: kit.agent, ledgerFile: process.env.EXTERNAL_AGENT_LEDGER_FILE ?? "out/external-agent-ledger.jsonl" }) : undefined;
  // Same account, so each one's spend proof lists the other's transactions too (live ledgers, kept current).
  if (ext) (kit.buyer.sharePayerWith(ext.ledger), ext.buyer.sharePayerWith(kit.ledger));
  const ref = kit.mandate.mandate.credential;
  const owner = process.env.OWNER_WALLET_FILE ? loadWalletExport(process.env.OWNER_WALLET_FILE) : undefined;
  const sw = ref ? new ConcordiumStopSwitch(kit.grpc, kit.mandate.mandate.owner, ref, owner?.signer) : undefined;
  Object.assign(backend, {
    network: `Concordium ${kit.cfg.network}`,
    mandate: kit.mandate,
    ledger: () => kit.ledger,
    otherAgents: ext ? () => [{ label: "your external agent", mandate: ext.mandate, ledger: ext.ledger }] : undefined,
    explorer: (tx: string) => explorerTx(kit.cfg, tx),
    verifierUrl: process.env.SIGNET_VERIFIER_URL,
    credentialStatus: async () => (sw ? sw.status() : ref ? "unverifiable" : "none"),
    agentKey: async () => (kit.agentKey?.status ? kit.agentKey.status() : { holder: "file", state: "unlocked" }),
    // The badge counts as active only when it is found, active and its card matches the on-chain hash.
    badgeStatus: async () => kit.registry.check(kit.badge).then((v) => ({ active: v.verified, mandateHash: v.mandateHash })),
    publicLinks: {
      badge: explorerInstance(kit.cfg, `${kit.cfg.registryContract.index},${kit.cfg.registryContract.subindex}`),
      stop: ref ? explorerInstance(kit.cfg, ref.registry) : undefined,
    },
    agentWallet: async () => ({ address: kit.agent.address, asset: kit.cfg.asset, balance: (await accountBalance(kit.grpc, kit.agent.address, kit.cfg.asset)).toString() }),
    topUpUrl: process.env.SIGNET_TOPUP_URL,
    previewTask: (id: string) => previewTask(kit.buyer, id, CATALOG, { badge: shop.badge, name: shop.name }),
    ask: askOn()
      ? (text: string, opts: { onText: (s: string) => void; abort: AbortController }) =>
          askMoss(async () => {
            const { ShoppingToolbox } = await import("../agent/toolbox.js");
            return new ShoppingToolbox({ buyer: kit.buyer, directory: kit.directory, web: { pages: [], inbox: [] }, ledger: kit.ledger, actor: kit.badge, decimals: 6 });
          }, text, opts)
      : undefined,
    connect: {
      toolbox: () => new ShoppingToolbox({ buyer: kit.buyer, directory: kit.directory, web: { pages: [], inbox: [] }, ledger: kit.ledger, actor: kit.badge, decimals: 6 }),
      tokensFile: process.env.SIGNET_AGENT_TOKENS_FILE ?? "out/agent-tokens.json",
    },
    // Stop and Resume are signed in the owner's wallet from the page; an owner key file is only a fallback.
    stop: sw && owner ? () => sw.stop() : undefined,
    resume: sw && owner ? () => sw.resume() : undefined,
    walletTx: sw ? { plan: (k: "stop" | "resume") => sw.plan(k), settle: (k: "stop" | "resume", tx: string) => sw.settle(k, tx) } : undefined,
    runTask: (id: string) =>
      runTask(kit.buyer, merchantUrl, id, {
        shortNext: (on) => (shortNext = on),
        lookalikeUrl,
        external: ext
          ? async () => {
              const o = await ext.buyer.purchase(merchantUrl, [{ sku: "bread", qty: 1 }]);
              return o.status === "paid"
                ? `Your external agent (an Ethereum key bound to your account in CIS-8) paid ${money(o.receipt.paid, 6, o.receipt.asset)} for bread; FreshMart checked the binding on chain.`
                : `Your external agent was refused: ${o.reasons.join(", ")}.`;
            }
          : undefined,
      }),
    // The dispute file, signed by the agent's account, with FreshMart's receipt proof and clearing record.
    disputeFile: async (id: string) => {
      const clearing = await fetch(new URL(`/orders/${encodeURIComponent(id)}/clearing`, merchantUrl)).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
      const receiptProof = await fetchReceiptProof(merchantUrl, id).catch(() => undefined);
      return buildDisputeFile(kit.ledger, id, { side: "agent", badge: kit.badge, mandate: kit.mandate, receiptProof, clearing, signer: kit.prover });
    },
  } satisfies Partial<OwnerBackend>);
  const url = await page.start(port);
  const shopSignIn = publicSignIn(process.env.MERCHANT_CONSOLE_URL, `${shop.name}'s merchant console`);
  const shopConsole = new MerchantConsole(
    {
      name: shop.name, badge: shop.badge, domain: shop.domain, network: `Concordium ${shop.cfg.network}`, decimals: 6, asset: shop.cfg.asset,
      ledger: () => shop.ledger,
      view: () => shop.app.view,
      explorer: (tx: string) => explorerTx(shop.cfg, tx),
      identity: shop.identity,
    },
    { signIn: shopSignIn?.(() => shop.accounts, () => shop.verifier) },
  );
  const merchant = { console: shopConsole, url: await shopConsole.start(merchantPort(port)) };
  return { console: page, backend, url, merchant, live: { kit, shop, merchantUrl }, close: () => (clearInterval(anchorTimer), page.close(), shopConsole.close(), server.close(), cloneServer.close()) };
}
