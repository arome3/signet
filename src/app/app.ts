import { buildMockScenario, CATALOG, FARM_BOX, METERED_DATA_AGENT } from "../../demo/scenario.js";
import { fetchReceiptProof } from "../buyer/agent.js";
import { buildDisputeFile } from "../core/dispute.js";
import { OwnerConsole, type OwnerBackend } from "../owner/console.js";
import { checkOwnIdentity, MerchantConsole } from "../seller/console.js";
import { MOCK_IDP } from "../mock/world.js";
import { runTask, TASKS } from "./tasks.js";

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

/** Offline: a mock Concordium; every flow works without keys or a network. */
export async function mockApp(port = 4040): Promise<SignetApp> {
  let page!: OwnerConsole;
  const short: string[] = [];
  const s = await buildMockScenario({
    walletProofs: true,
    credential: true,
    spendProof: true,
    signedOffers: true,
    clearing: { shortDeliver: short, bond: true },
    extraShops: [METERED_DATA_AGENT, { ...FARM_BOX, payOnDelivery: { short: () => short } }],
    witness: true,
    trackRecords: true,
    // Ada answers on the owner page; when she approves, her (mock) wallet makes the proof.
    ownerWallet: (inner) => ({ present: async (req, d) => ((await page.confirm(d)) ? inner.present(req, d) : undefined) }),
  });
  const ref = s.signedMandate.mandate.credential!;
  const reader = s.world.credentialReader();
  const backend: OwnerBackend = {
    agentName: "Kit",
    network: "Offline demo · mock Concordium",
    decimals: 6,
    mandate: s.signedMandate,
    ledger: () => s.kitLedger,
    credentialStatus: async () => (await reader.status(ref.registry, ref.holderKey)) ?? "unverifiable",
    agentKeySeed: () => s.credential?.holder.privateKey,
    stop: async () => (s.stopKit(), undefined),
    resume: async () => (s.restoreKit(), undefined),
    tasks: [...TASKS],
    runTask: (id) => runTask(s.kit, s.shopUrl, id, { shortNext: (on) => (on ? short.push("eggs", "vegbox") : short.splice(0)), dataAgentUrl: s.extra.pricecheck.url, podShopUrl: s.extra.farmbox.url }),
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
export async function liveApp(port = 4040): Promise<SignetApp> {
  process.env.SIGNET_CLEARING ??= "1";
  // The app IS the owner's page: approvals are cards answered in the owner's wallet there, never a
  // terminal prompt (which a server, or a background run, cannot answer).
  process.env.OWNER_APPROVAL = "wallet";
  const { liveBuyer, liveMerchant } = await import("../live.js");
  const { explorerTx, loadWalletExport } = await import("../concordium/config.js");
  const { ConcordiumStopSwitch } = await import("../concordium/stop.js");
  let shortNext = false;
  const shop = liveMerchant(CATALOG, {
    deliver: (order) => order.lines.map((l) => ({ sku: l.sku, qty: shortNext && l.sku === "eggs" && l.qty >= 2 ? l.qty - 1 : l.qty })),
  });
  const shopPort = Number(process.env.MERCHANT_PORT ?? 4021);
  const server = shop.app.listen(shopPort, "127.0.0.1");
  const merchantUrl = process.env.MERCHANT_URL ?? `http://127.0.0.1:${shopPort}`;

  // Live: no data agent runs on testnet yet, so the agent-to-agent task is offered offline only.
  const backend = { agentName: process.env.AGENT_NAME ?? "Kit", network: "Concordium testnet", decimals: 6, tasks: TASKS.filter((t) => t.id !== "compare" && t.id !== "pod") } as OwnerBackend;
  const page = new OwnerConsole(backend);
  const kit = liveBuyer({ wallet: page });
  const ref = kit.mandate.mandate.credential;
  const owner = process.env.OWNER_WALLET_FILE ? loadWalletExport(process.env.OWNER_WALLET_FILE) : undefined;
  const sw = ref ? new ConcordiumStopSwitch(kit.grpc, kit.mandate.mandate.owner, ref, owner?.signer) : undefined;
  Object.assign(backend, {
    network: `Concordium ${kit.cfg.network}`,
    mandate: kit.mandate,
    ledger: () => kit.ledger,
    explorer: (tx: string) => explorerTx(kit.cfg, tx),
    credentialStatus: async () => (sw ? sw.status() : ref ? "unverifiable" : "none"),
    // Stop and Resume are signed in the owner's wallet from the page; an owner key file is only a fallback.
    stop: sw && owner ? () => sw.stop() : undefined,
    resume: sw && owner ? () => sw.resume() : undefined,
    walletTx: sw ? { plan: (k: "stop" | "resume") => sw.plan(k), settle: (k: "stop" | "resume", tx: string) => sw.settle(k, tx) } : undefined,
    runTask: (id: string) => runTask(kit.buyer, merchantUrl, id, { shortNext: (on) => (shortNext = on) }),
    // The dispute file, signed by the agent's account, with FreshMart's receipt proof and clearing record.
    disputeFile: async (id: string) => {
      const clearing = await fetch(new URL(`/orders/${encodeURIComponent(id)}/clearing`, merchantUrl)).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
      const receiptProof = await fetchReceiptProof(merchantUrl, id).catch(() => undefined);
      return buildDisputeFile(kit.ledger, id, { side: "agent", badge: kit.badge, mandate: kit.mandate, receiptProof, clearing, signer: kit.prover });
    },
  } satisfies Partial<OwnerBackend>);
  const url = await page.start(port);
  const shopConsole = new MerchantConsole({
    name: shop.name, badge: shop.badge, domain: shop.domain, network: `Concordium ${shop.cfg.network}`, decimals: 6, asset: shop.cfg.asset,
    ledger: () => shop.ledger,
    view: () => shop.app.view,
    explorer: (tx: string) => explorerTx(shop.cfg, tx),
    identity: shop.identity,
  });
  const merchant = { console: shopConsole, url: await shopConsole.start(merchantPort(port)) };
  return { console: page, backend, url, merchant, live: { kit, shop, merchantUrl }, close: () => (page.close(), shopConsole.close(), server.close()) };
}
