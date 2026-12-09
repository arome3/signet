import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AutoConsent, QuorumConsent, strongFor, WalletConsent } from "../src/core/consent.js";
import { companySpec, WalletAttributeProver, type CompanyProof } from "../src/core/proofs.js";
import { AuditLedger } from "../src/core/ledger.js";
import { mandateHash, parseMandate, signMandate, type Mandate } from "../src/core/mandate.js";
import { credentialMetadataHash, generateHolderKey, type HolderKey } from "../src/core/credential.js";
import { LogPublisher, Witness } from "../src/core/witness.js";
import { controllerTxt } from "../src/core/offerreceipt.js";
import type { ConsentProvider, ConsentRequest, PaymentRail, PresentationWallet } from "../src/core/types.js";
import type { EvmSpendReader, EvmWalletReader } from "../src/core/evm.js";
import { USDC_BASE_SEPOLIA } from "../src/core/evm.js";
import { MockBase } from "../src/mock/base.js";
import { EscrowPayer, escrowHolds, type SignetEscrowOperator } from "../src/evm/escrow-operator.js";
import type { LockBook } from "../src/core/bond.js";
import type { Order } from "../src/core/protocol.js";
import { exportAp2 } from "../src/core/ap2.js";
import { SignetBuyer, type DeliveryOutcome, type PurchaseOutcome } from "../src/buyer/agent.js";
import { buildDirectory, signListing } from "../src/core/directory.js";
import { catalogListing, createMerchantApp, listenMerchant, type CatalogItem } from "../src/seller/merchant.js";
import { MOCK_CIS8, MOCK_IDP, MockWorld } from "../src/mock/world.js";
import { cis8Proof, externalAddress, externalAgentId, externalPublicKey, META_MANDATE, META_PAYER, type ExternalKey } from "../src/core/external-agent.js";
import { randomPrivateKey } from "../src/core/secp256k1.js";
import type { SignedMandate } from "../src/core/mandate.js";

export const USDR = (n: number) => BigInt(Math.round(n * 1_000_000));

export const CATALOG: CatalogItem[] = [
  { sku: "bread", name: "Sourdough loaf", unitPrice: USDR(2.5), category: "groceries" },
  { sku: "milk", name: "Whole milk 1L", unitPrice: USDR(1.8), category: "groceries" },
  { sku: "eggs", name: "Free-range eggs x12", unitPrice: USDR(3.2), category: "groceries" },
  { sku: "wine", name: "Rioja red 75cl", unitPrice: USDR(12), category: "alcohol", ageRestricted: 18 },
  { sku: "champagne", name: "Champagne brut 75cl", unitPrice: USDR(45), category: "alcohol", ageRestricted: 18 },
  { sku: "cigarettes", name: "Cigarettes x20", unitPrice: USDR(9), category: "tobacco", ageRestricted: 18 },
];

/**
 * PriceCheck: a data agent (badge-verified, business-owned) that sells one price comparison per call.
 * Agent-to-agent commerce: Kit pays it over x402 under Ada's mandate and gets the data, signed.
 */
export const DATA_AGENT = {
  key: "pricecheck",
  name: "PriceCheck",
  domain: "pricecheck.example",
  catalog: [{ sku: "compare", name: "Price comparison, one basket", unitPrice: USDR(0.05), category: "data" }],
  digital: (order: Order, call?: number) => ({
    for: order.id,
    ...(call ? { call } : {}),
    quotes: CATALOG.filter((c) => c.category === "groceries").map((c) => ({ shop: "FreshMart", sku: c.sku, price: c.unitPrice.toString() })),
    cheapest: "FreshMart",
  }),
};

/** PriceCheck sold per use (x402 `upto` on a lock): Kit holds the cap, uses some, pays only for those. */
export const METERED_DATA_AGENT = {
  ...DATA_AGENT,
  catalog: DATA_AGENT.catalog.map((c) => ({ ...c, metered: true })),
  payOnDelivery: {},
};

/** A market stall that haggles: it takes counter-offers down to 90% of its listed prices. */
export const MARKET_STALL = {
  key: "stall",
  name: "MarketStall",
  domain: "marketstall.example",
  catalog: [{ sku: "basket", name: "Seasonal fruit basket", unitPrice: USDR(16), category: "groceries" }],
  negotiation: { floorBps: 9000 },
};

/** A cafe paid in USDC on Base: a Concordium-verified business whose Base address is in its signed listing. */
export const baseCafe = (chain: MockBase, payTo = "0x" + "ca".repeat(20)) => ({
  key: "basecafe",
  name: "BaseCafe",
  domain: "basecafe.example",
  catalog: [{ sku: "coffee", name: "Flat white", unitPrice: USDR(3.5), category: "groceries" }],
  evm: { rail: chain.rail(), asset: USDC_BASE_SEPOLIA.address, payTo, network: chain.network, spend: chain.spendReader(), wallets: chain.walletReader() },
});

/**
 * BaseCafe taking payment on delivery on Base: the x402 auth-capture escrow, the arbiter's operator named in
 * every offer (core/escrow.ts). `short()` lists skus it hands over one short.
 */
export const baseCafeOnDelivery = (chain: MockBase, operator: SignetEscrowOperator, short?: () => string[]) => {
  const cafe = baseCafe(chain);
  return { ...cafe, evm: { ...cafe.evm, rail: chain.escrowRail(operator), escrow: { operator: operator.address, holds: escrowHolds(chain.escrow()) } }, payOnDelivery: { short } };
};

/** A grocer that takes payment on delivery: Kit's money is held in a lock and captured for what arrives. */
export const FARM_BOX = {
  key: "farmbox",
  name: "FarmBox",
  domain: "farmbox.example",
  catalog: [{ sku: "vegbox", name: "Vegetable box", unitPrice: USDR(6.4), category: "groceries" }],
};

export function adaMandate(agent: string, owner: string): Mandate {
  return parseMandate({
    version: 1,
    agent,
    owner,
    asset: "USDR",
    perPaymentLimit: USDR(20).toString(),
    dailyLimit: USDR(50).toString(),
    hardLimit: USDR(200).toString(),
    blockedCategories: ["tobacco"],
    merchantPolicy: { requireVerifiedBadge: true, requireBusinessOwner: true },
    validUntil: new Date(Date.now() + 30 * 86400_000).toISOString(),
  });
}

async function listen(app: ReturnType<typeof createMerchantApp>, port = 0): Promise<{ url: string; server: Server }> {
  const server = await listenMerchant(app, port, "127.0.0.1");
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/**
 * Offline world for the demo and tests:
 *  - Ada (human, born 1995) owns "Kit", a shopping agent with its own agent-IDP account.
 *  - FreshMart is a business-verified merchant agent.
 *  - "FreshMart" impostor: registered, but its Agent Card was tampered with.
 *  - Teen-owned agent and an unregistered rogue script.
 */
export async function buildMockScenario(
  opts: {
    consent?: ConsentProvider;
    approve?: boolean | ((r: ConsentRequest) => boolean);
    /** What FreshMart actually charges; its directory listing always shows CATALOG. */
    shopCatalog?: CatalogItem[];
    approvalTimeoutMs?: number;
    /** Persist FreshMart's order state here (enables restartShop to keep it). */
    shopStateFile?: string;
    /** Negotiation: FreshMart takes counter-offers down to floorBps of list; Kit opens at openingBps. */
    negotiation?: { floorBps?: number; openingBps?: number };
    /**
     * The live design: Ada approves and proves her age in her own wallet (verifiable presentations
     * checked against the chain), FreshMart proves its legal name, and Kit requires that company proof.
     */
    walletProofs?: boolean;
    /**
     * More merchants, each a real Signet merchant with a business identity and badge. `listed: false`
     * keeps one out of the directory; `listedCatalog` is what its signed listing shows when the server
     * charges something else.
     */
    extraShops?: { key: string; name: string; domain: string; catalog: CatalogItem[]; listedCatalog?: CatalogItem[]; listed?: boolean; digital?: (order: Order, call?: number) => unknown; /** Pay on delivery (core/hold.ts); `short()` lists skus it hands over one short right now. */ payOnDelivery?: { short?: () => string[] }; /** Takes counter-offers down to floorBps of list (core/negotiation.ts). */ negotiation?: { floorBps: number }; /** Paid on another chain (e.g. Base): its rail, asset, payee address there, and the chain's spend reader. */ evm?: { rail: PaymentRail; asset: string; payTo: string; network: string; spend: EvmSpendReader; wallets?: EvmWalletReader; /** Pay on delivery through the x402 auth-capture escrow: the arbiter's operator and the escrow as a lock book. */ escrow?: { operator: string; holds: LockBook } }; /** Mount the shop's own routes (e.g. behind paywall(sku)) before it starts. */ routes?: (app: ReturnType<typeof createMerchantApp>) => void }[];
    /** Wrap FreshMart's payment rail (tests: a settlement whose outcome comes back unknown). */
    shopRail?: (rail: PaymentRail) => PaymentRail;
    /** Kit's HTTP client (tests and the attack scene wrap it to capture requests). */
    kitFetch?: typeof fetch;
    /**
     * The kill switch: Ada runs a CIS-4 registry, Kit's mandate names its credential, FreshMart checks it
     * on every payment and Kit signs each order with the holder key. `stopKit()` is Ada's Stop button.
     */
    credential?: boolean;
    /** Shared budget counter: Kit's mandate records spendFrom; merchants compute its spending from chain. */
    spendProof?: boolean;
    /** Witnessed log: FreshMart publishes C2SP checkpoints cosigned by a witness; Kit requires them. */
    witness?: boolean;
    /** Clearing: FreshMart promises delivery and refunds; `shortDeliver` lists skus it hands over one short. */
    clearing?: { shortDeliver?: string[]; appealSeconds?: number; /** FreshMart bonds every refund with a lock the arbiter can pay from. */ bond?: boolean; /** Kit pays with a lock and captures on delivery (core/hold.ts). */ payOnDelivery?: boolean };
    /**
     * Company mode: Ada's account stands for the company; `directors` accounts approve by the matrix
     * `tiers` (each director approves when `approve(i)` says so). Kit asks them through QuorumConsent.
     */
    company?: { directors: number; tiers: { above: bigint; required: number }[]; approve?: (director: number) => boolean; splitWindowMinutes?: number };
    /**
     * AP2 interop: Ada's CIS-4 registry has an issuer key that issues today's AP2 open payment mandate;
     * Kit closes it for each payment within the limits; FreshMart requires and verifies it.
     */
    ap2?: boolean;
    /** Kit reads each merchant's signed track record before buying and requires a valid one. */
    trackRecords?: boolean;
    /** Changes to Ada's default mandate for Kit (for example a velocity limit). */
    mandate?: Partial<Mandate>;
    /** Put something in front of Ada's wallet (the owner page asks her before the mock wallet proves). */
    ownerWallet?: (inner: PresentationWallet) => PresentationWallet;
    /** x402 offer-and-receipt: FreshMart signs offers and receipts; its DNS authorises the key; Kit requires it. */
    signedOffers?: boolean;
    /**
     * "Base", an agent that runs on Base with its own EVM key. Ada binds the key to her account in the CIS-8
     * External Key Registry and names it in Base's mandate; Base signs each order with it. `badge`: Base also
     * has a CIS-8004 badge (otherwise its Signet id is its CAIP-10 address). `merchantAccepts: false` runs
     * FreshMart without external-agent support.
     */
    /**
     * External (EVM-key) agent. With `onBase`, its mandate is in USDC on Base and it pays there with its own
     * key; a Base merchant (BaseCafe) joins the directory with its Base address in its signed listing.
     */
    externalAgent?: { badge?: boolean; merchantAccepts?: boolean; onBase?: MockBase; /** On Base, pay from a 1-of-1 smart wallet (Safe) owned by the agent's key, as XDC AI wallets are. */ smartWallet?: boolean; /** Pay on delivery on Base through this escrow operator (the arbiter's). */ escrow?: SignetEscrowOperator };
  } = {},
) {
  const world = new MockWorld();

  const ada = world.createAccount("human", { dob: "1995-04-12" });
  // Agent IDP flow: Ada reveals only her date of birth to the agent's identity.
  const kitAccount = world.createAccount("agent", { dob: "1995-04-12" });
  // Ada owns Kit's badge (only she can change its signet.mandate); Kit's account is the badge's agentWallet and pays.
  const kitBadge = world.registerAgent(ada.address, { agentWallet: kitAccount.address });
  world.mint(kitAccount.address, "USDR", USDR(150));

  const shop = world.createAccount("business", { attributes: { legalName: "FreshMart Groceries Ltd", legalCountry: "NG" } });
  const shopBadge = world.registerAgent(shop.address);
  // A bonding shop locks each payment, so it refunds on its own note from working float, as a real shop would.
  if (opts.clearing?.bond) world.mint(shop.address, "USDR", USDR(100));

  const fake = world.createAccount("business");
  const fakeBadge = world.registerAgent(fake.address);
  world.tamperCard(fakeBadge);

  const teen = world.createAccount("agent", { dob: "2010-09-01" });
  const teenBadge = world.registerAgent(teen.address, { agentWallet: teen.address });
  world.mint(teen.address, "USDR", USDR(50));

  const merchantLedger = new AuditLedger();
  const wp = opts.walletProofs;
  const adaWallet = world.wallet(ada.address);
  const ownerWallet = opts.ownerWallet?.(adaWallet) ?? adaWallet;
  // FreshMart answers its own company request once, from its business account, and serves the proof.
  let companyProof: CompanyProof | undefined;
  if (wp) {
    const request = await world.proofRequester(shop.address).create(companySpec(shopBadge, "freshmart.example", [MOCK_IDP.business]));
    companyProof = { v: 1, badge: shopBadge, request, presentation: await world.wallet(shop.address).present(request, { title: "Prove your company", text: "legalName, legalCountry" }) };
  }
  const shopProofs = wp ? { requester: world.proofRequester(shop.address), checker: world.presentationChecker(shop.address), ageIssuers: [MOCK_IDP.human, MOCK_IDP.agent] } : undefined;
  const arbiter = world.createAccount("human");
  const offerKey = opts.signedOffers ? generateHolderKey() : undefined;
  if (offerKey) world.dnsTxt.set("_controllers.freshmart.example", [controllerTxt(offerKey.publicKey)]);
  const witnessKey = generateHolderKey();
  const shopLog = opts.witness ? new LogPublisher("freshmart.example/signet-log", generateHolderKey().privateKey, merchantLedger) : undefined;
  const kitLedger = new AuditLedger();
  const kitLog = opts.witness ? new LogPublisher("signet.example/agents/kit", generateHolderKey().privateKey, kitLedger) : undefined;
  // The logs the witness cosigns (extra shops add theirs below).
  const witnessedLogs = new Map<string, string>(shopLog && kitLog ? [[shopLog.origin, shopLog.vkey], [kitLog.origin, kitLog.vkey]] : []);
  const witness =
    shopLog && kitLog
      ? new Witness("witness.signet.example", witnessKey.privateKey, witnessedLogs)
      : undefined;
  const makeShop = () =>
    createMerchantApp({
      name: "FreshMart",
      domain: "freshmart.example",
      badge: shopBadge,
      payTo: shop.address,
      asset: "USDR",
      catalog: opts.shopCatalog ?? CATALOG,
      prover: world.prover(shop.address),
      rail: opts.shopRail ? opts.shopRail(world.rail()) : world.rail(),
      chain: world.chainReader(),
      registry: world.registry(),
      verifier: world.verifier(),
      attributes: world.attributeVerifier(),
      ledger: merchantLedger,
      stateFile: opts.shopStateFile,
      proofs: shopProofs,
      companyProof,
      ap2: opts.ap2 ? { require: true } : undefined,
      credentials: { reader: world.credentialReader() },
      external: opts.externalAgent && opts.externalAgent.merchantAccepts !== false ? { reader: world.externalKeyReader() } : undefined,
      spend: world.spendReader(),
      offerKey,
      ...(opts.negotiation?.floorBps ? { negotiation: { floorBps: opts.negotiation.floorBps } } : {}),
      log: shopLog && witness ? { publisher: shopLog, witness: (b) => witness.addCheckpoint(b), anchor: world.anchorSink(shop.address) } : undefined,
      clearing: opts.clearing
        ? {
            refund: async (to, amount, asset, memo) => world.transfer(shop.address, to, asset, amount, memo),
            arbiter: arbiter.address,
            appealSeconds: opts.clearing.appealSeconds ?? 600,
            deliver: (order) => order.lines.map((l) => ({ sku: l.sku, qty: opts.clearing?.shortDeliver?.includes(l.sku) && l.qty >= 2 ? l.qty - 1 : l.qty })),
            bond: opts.clearing.bond ? world.lockBook() : undefined,
            holds: opts.clearing.payOnDelivery ? world.lockBook() : undefined,
          }
        : undefined,
    });
  const fakeApp = createMerchantApp({
    name: "FreshMart",
    domain: "freshmart.example",
    badge: fakeBadge,
    payTo: fake.address,
    asset: "USDR",
    catalog: CATALOG,
    prover: world.prover(fake.address),
    rail: world.rail(),
    registry: world.registry(),
    verifier: world.verifier(),
    attributes: world.attributeVerifier(),
    ledger: new AuditLedger(),
  });
  let shopApp = makeShop();
  let shopSrv = await listen(shopApp);
  const fakeSrv = await listen(fakeApp);
  const extra: Record<string, { name: string; domain: string; url: string; badge: string; account: string; listed: boolean; server: Server; ledger: AuditLedger }> = {};
  for (const e of opts.extraShops ?? []) {
    const acct = world.createAccount("business", { attributes: { legalName: `${e.name} Ltd`, legalCountry: "NG" } });
    const badge = world.registerAgent(acct.address);
    // Held to the same bar as FreshMart: a company proof (live design) and signed offers authorised in DNS.
    const extraCompanyProof = wp
      ? await (async () => {
          const request = await world.proofRequester(acct.address).create(companySpec(badge, e.domain, [MOCK_IDP.business]));
          return { v: 1 as const, badge, request, presentation: await world.wallet(acct.address).present(request, { title: "Prove your company", text: "legalName, legalCountry" }) };
        })()
      : undefined;
    const extraOfferKey = opts.signedOffers ? generateHolderKey() : undefined;
    const extraLedger = new AuditLedger();
    const extraLog = witness ? new LogPublisher(`${e.domain}/signet-log`, generateHolderKey().privateKey, extraLedger) : undefined;
    if (extraLog) witnessedLogs.set(extraLog.origin, extraLog.vkey);
    if (extraOfferKey) world.dnsTxt.set(`_controllers.${e.domain}`, [controllerTxt(extraOfferKey.publicKey)]);
    const app = createMerchantApp({
      name: e.name,
      domain: e.domain,
      badge,
      payTo: e.evm?.payTo ?? acct.address,
      asset: e.evm?.asset ?? "USDR",
      catalog: e.catalog,
      prover: world.prover(acct.address),
      rail: e.evm?.rail ?? world.rail(),
      ...(e.evm ? { evmSpend: e.evm.spend, ...(e.evm.wallets ? { evmWallets: e.evm.wallets } : {}), external: { reader: world.externalKeyReader() } } : {}),
      registry: world.registry(),
      verifier: world.verifier(),
      attributes: world.attributeVerifier(),
      ledger: extraLedger,
      credentials: { reader: world.credentialReader() },
      spend: world.spendReader(),
      digital: e.digital,
      log: extraLog && witness ? { publisher: extraLog, witness: (b) => witness.addCheckpoint(b), anchor: world.anchorSink(acct.address) } : undefined,
      companyProof: extraCompanyProof,
      offerKey: extraOfferKey,
      ...(e.negotiation ? { negotiation: e.negotiation } : {}),
      clearing: e.payOnDelivery
        ? {
            refund: async (to, amount, asset, memo) => world.transfer(acct.address, to, asset, amount, memo),
            arbiter: arbiter.address,
            appealSeconds: opts.clearing?.appealSeconds ?? 600,
            deliver: (order) => order.lines.map((l) => ({ sku: l.sku, qty: e.payOnDelivery?.short?.().includes(l.sku) && l.qty >= 2 ? l.qty - 1 : l.qty })),
            holds: e.evm?.escrow?.holds ?? world.lockBook(),
            ...(e.evm?.escrow ? { escrowOperator: e.evm.escrow.operator } : {}),
          }
        : undefined,
    });
    e.routes?.(app);
    const srv = await listen(app);
    extra[e.key] = { name: e.name, domain: e.domain, url: srv.url, badge, account: acct.address, listed: e.listed !== false, server: srv.server, ledger: extraLedger };
  }

  // Directory: FreshMart proves freshmart.example in DNS and lists its catalog. The impostor also
  // applies as "FreshMart" and is refused. Mock endpoints are loopback, so that is allowed here only.
  world.proveDomain("freshmart.example", shop.address);
  const operator = world.createAccount("business");
  const shopInfo = { badge: shopBadge, name: "FreshMart", domain: "freshmart.example", asset: "USDR", catalog: CATALOG };
  const domains = world.domainVerifier();
  const extraListings = [];
  for (const e of opts.extraShops ?? []) {
    const x = extra[e.key];
    if (!x.listed) continue;
    world.proveDomain(e.domain, x.account);
    extraListings.push(await signListing(catalogListing({ badge: x.badge, name: e.name, domain: e.domain, asset: e.evm?.asset ?? "USDR", catalog: e.listedCatalog ?? e.catalog, ...(e.evm ? { payTo: { [e.evm.network]: e.evm.payTo } } : {}) }, x.url), world.prover(x.account)));
  }
  const { directory, refused: refusedListings } = await buildDirectory(
    [
      await signListing(catalogListing(shopInfo, shopSrv.url), world.prover(shop.address)),
      await signListing(catalogListing({ ...shopInfo, badge: fakeBadge }, fakeSrv.url), world.prover(fake.address)),
      ...extraListings,
    ],
    world.prover(operator.address),
    { registry: world.registry(), verifier: world.verifier(), domains, allowLoopbackEndpoints: true },
  );
  const directoryCfg = { listings: directory, operator: operator.address, domains, allowLoopbackEndpoints: true };

  // Ada signs Kit's mandate with her own account and publishes its hash on Kit's badge.
  const ap2Issuer = opts.ap2 ? generateHolderKey() : undefined;
  let mandate = opts.mandate ? parseMandate({ ...adaMandate(kitBadge, ada.address), ...opts.mandate }) : adaMandate(kitBadge, ada.address);
  const directors = Array.from({ length: opts.company?.directors ?? 0 }, () => world.createAccount("human"));
  if (opts.company)
    mandate = parseMandate({
      ...mandate,
      approvals: { approvers: directors.map((d) => d.address), tiers: opts.company.tiers.map((t) => ({ above: t.above.toString(), required: t.required })) },
      ...(opts.company.splitWindowMinutes ? { splitWindowMinutes: opts.company.splitWindowMinutes } : {}),
    });
  const companyConsent = opts.company
    ? new QuorumConsent(mandate, directors.map((d, i) => ({ account: d.address, provider: new AutoConsent(opts.company!.approve?.(i) ?? true, world.prover(d.address)) })))
    : undefined;
  if (opts.spendProof) mandate = parseMandate({ ...mandate, spendFrom: { nonce: world.nextNonce(kitAccount.address).toString(), height: world.height.toString() } });
  let credential: { registry: string; holder: HolderKey } | undefined;
  if (opts.credential) {
    const registry = world.initCredentialRegistry(ada.address, undefined, ap2Issuer?.publicKey);
    const holder = generateHolderKey();
    mandate = parseMandate({ ...mandate, credential: { registry, holderKey: holder.publicKey } });
    world.registerCredential(ada.address, registry, {
      holderKey: holder.publicKey,
      holderRevocable: true,
      validFrom: Date.now() - 60_000,
      validUntil: Date.parse(mandate.validUntil),
      metadataUrl: "https://signet.example/credentials/kit.json",
      metadataHash: credentialMetadataHash(mandate),
    });
    credential = { registry, holder };
  }
  const signedMandate = await signMandate(mandate, world.prover(ada.address));
  world.publishMandate(kitBadge, mandateHash(mandate), ada.address);
  const kit = new SignetBuyer({
    badge: kitBadge,
    mandate: signedMandate,
    prover: world.prover(kitAccount.address),
    attributes: wp ? new WalletAttributeProver(ownerWallet, ada.address) : world.attributeProver(kitAccount.address),
    rail: world.rail(kitAccount.address),
    // Kit's own account anchors its delegations (their slices are reserved on chain).
    anchor: world.anchorSink(kitAccount.address),
    ...(opts.negotiation?.openingBps ? { negotiate: { openingBps: opts.negotiation.openingBps } } : {}),
    registry: world.registry(),
    verifier: world.verifier(),
    // Simulated Ada: approves and signs with her key (or, with walletProofs, in her wallet), so FreshMart can check the approval itself.
    consent: opts.consent ?? companyConsent ?? (wp ? new WalletConsent(world.proofRequester(kitAccount.address), ownerWallet, { issuers: [MOCK_IDP.human], strong: { checker: world.presentationChecker(), when: strongFor(mandate) } }) : new AutoConsent(opts.approve ?? true, world.prover(ada.address))),
    proofs: wp ? { checker: world.presentationChecker(), businessIssuers: [MOCK_IDP.business], requireCompanyProof: true } : undefined,
    ledger: kitLedger,
    directory: directoryCfg,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    fetch: opts.kitFetch,
    credential: credential ? { reader: world.credentialReader(), holderPrivateKey: credential.holder.privateKey } : undefined,
    spendReader: world.spendReader(),
    logs: witness ? { witnessVkeys: [witness.vkey], requireWitness: true } : undefined,
    log: kitLog && witness ? { publisher: kitLog, witness: (b) => witness.addCheckpoint(b) } : undefined,
    requireSignedOffers: opts.signedOffers,
    trackRecords: opts.trackRecords ? { require: true } : undefined,
    locks: opts.clearing?.bond || opts.clearing?.payOnDelivery || opts.extraShops?.some((e) => e.payOnDelivery) ? world.lockBook() : undefined,
    // Today's AP2 open payment mandate, issued by Ada's registry key for the merchants she lists.
    ap2: ap2Issuer ? { openPayment: () => exportAp2(mandate, { network: "testnet", issuerSeed: ap2Issuer.privateKey, payees: [{ id: shopBadge, name: "FreshMart", website: "https://freshmart.example" }] }).payment } : undefined,
  });
  kitLedger.append({ type: "mandate_published", actor: kitBadge, data: { mandate: kit.mandateHash, owner: ada.address, asset: mandate.asset, perPaymentLimit: mandate.perPaymentLimit, dailyLimit: mandate.dailyLimit } });

  const teenMandate = adaMandate(teenBadge, teen.address);
  world.publishMandate(teenBadge, mandateHash(teenMandate), teen.address);
  const teenAgent = new SignetBuyer({
    badge: teenBadge,
    mandate: await signMandate(teenMandate, world.prover(teen.address)),
    prover: world.prover(teen.address),
    attributes: wp ? new WalletAttributeProver(world.wallet(teen.address), teen.address) : world.attributeProver(teen.address),
    rail: world.rail(teen.address),
    registry: world.registry(),
    verifier: world.verifier(),
    consent: new AutoConsent(true, world.prover(teen.address)),
    ledger: new AuditLedger(),
    directory: directoryCfg,
  });

  let base: { buyer: SignetBuyer; id: string; account: string; privateKey: string; key: ExternalKey; signedMandate: SignedMandate; ledger: AuditLedger } | undefined;
  if (opts.externalAgent) {
    const privateKey = Buffer.from(randomPrivateKey()).toString("hex");
    const key: ExternalKey = { namespace: "eip155:84532", keyType: "secp256k1-compressed", publicKey: externalPublicKey(privateKey) };
    // Base pays from its own small Concordium account (the owner tops it up); its EVM key is its identity.
    const baseAccount = world.createAccount("agent", { dob: "1995-04-12" });
    world.mint(baseAccount.address, "USDR", USDR(150));
    const id = opts.externalAgent.badge ? world.registerAgent(ada.address, { agentWallet: baseAccount.address }) : externalAgentId(key);
    // On Base: the mandate is in USDC there (same limits), and the agent's own key holds the USDC.
    const onBase = opts.externalAgent.onBase;
    const wallet = onBase && opts.externalAgent.smartWallet ? onBase.createWallet([externalAddress(key)]) : undefined;
    if (onBase) onBase.mint(wallet ?? externalAddress(key), USDR(150));
    const baseMandate = parseMandate({ ...adaMandate(id, ada.address), ...(onBase ? { asset: USDC_BASE_SEPOLIA.address } : {}), external: { registry: MOCK_CIS8, ...key, ...(wallet ? { wallet } : {}) } });
    const hash = mandateHash(baseMandate);
    // Ada binds Base's key to her account: the EVM key signs CIS-8's canonical message, Ada's account sends it.
    world.registerExternalKey(ada.address, key, cis8Proof(privateKey, world.cis8Message(ada.address, key)), { [META_MANDATE]: hash, [META_PAYER]: baseAccount.address });
    if (opts.externalAgent.badge) world.publishMandate(id, hash, ada.address);
    const ledger = new AuditLedger();
    const signedBase = await signMandate(baseMandate, world.prover(ada.address));
    const buyer = new SignetBuyer({
      badge: id,
      mandate: signedBase,
      prover: world.prover(baseAccount.address),
      attributes: world.attributeProver(baseAccount.address),
      rail: onBase ? (opts.externalAgent.escrow ? onBase.escrowRail(opts.externalAgent.escrow, privateKey, wallet ?? externalAddress(key)) : onBase.rail(privateKey, wallet ?? externalAddress(key))) : world.rail(baseAccount.address),
      ...(onBase && opts.externalAgent.escrow ? { escrow: new EscrowPayer({ address: wallet ?? externalAddress(key), privateKeyHex: privateKey }, opts.externalAgent.escrow, onBase.escrow()) } : {}),
      registry: world.registry(),
      verifier: world.verifier(),
      consent: new AutoConsent(typeof opts.approve === "boolean" ? opts.approve : true, world.prover(ada.address)),
      ledger,
      directory: directoryCfg,
      external: { privateKey, reader: world.externalKeyReader() },
    });
    base = { buyer, id, account: baseAccount.address, privateKey, key, signedMandate: signedBase, ledger };
  }

  const close = () => {
    shopSrv.server.closeAllConnections();
    shopSrv.server.close();
    fakeSrv.server.close();
    for (const x of Object.values(extra)) {
      x.server.closeAllConnections();
      x.server.close();
    }
  };

  /** Stops FreshMart and starts a fresh process-equivalent on the same port (state only from shopStateFile). */
  const restartShop = async () => {
    const port = Number(new URL(shopSrv.url).port);
    shopSrv.server.closeAllConnections();
    await new Promise<void>((r) => shopSrv.server.close(() => r()));
    // Let clients' pooled keep-alive sockets see the close before the new server takes the port; a real
    // client may otherwise get one "fetch failed" on a stale connection (buyers treat that on /pay as an
    // unknown outcome and keep the spend hold).
    await new Promise((r) => setTimeout(r, 50));
    shopApp = makeShop();
    shopSrv = await listen(shopApp, port);
  };

  /** Ada's Stop button: revoke Kit's mandate credential on chain. */
  const stopKit = () => {
    if (!credential) throw new Error("scenario built without credential");
    world.revokeCredential(ada.address, credential.registry, credential.holder.publicKey);
  };
  const restoreKit = () => {
    if (!credential) throw new Error("scenario built without credential");
    world.restoreCredential(ada.address, credential.registry, credential.holder.publicKey);
  };

  /** FreshMart's in-memory state (clearing records, log checkpoint) for its own console. */
  const shopView = () => shopApp.view;

  return { base, world, ada, directors, arbiter, credential, stopKit, restoreKit, witness, shopLog, kitLog, adaWallet, companyProof, kitAccount, kitBadge, kit, kitLedger, signedMandate, directory, directoryCfg, refusedListings, operator, fake, fakeBadge, shop, shopBadge, shopUrl: shopSrv.url, fakeUrl: fakeSrv.url, extra, merchantLedger, shopView, teenAgent, teenBadge, close, restartShop };
}

export type Scenario = Awaited<ReturnType<typeof buildMockScenario>>;

export interface Step {
  title: string;
  run: (s: Scenario) => Promise<PurchaseOutcome | DeliveryOutcome | { status: "http"; code: number; body: unknown }>;
  expect: "paid" | "denied" | "http403" | "refunded";
}

export const STEPS: Step[] = [
  { title: "Weekly groceries (inside the mandate)", expect: "paid", run: (s) => s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }, { sku: "milk", qty: 2 }, { sku: "eggs", qty: 1 }]) },
  { title: "Bottle of wine (merchant asks for proof the owner is over 18)", expect: "paid", run: (s) => s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }]) },
  { title: "Champagne for a party (over per-payment and daily limits, owner consent)", expect: "paid", run: (s) => s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }]) },
  { title: "Cigarettes (blocked by the owner's mandate)", expect: "denied", run: (s) => s.kit.purchase(s.shopUrl, [{ sku: "cigarettes", qty: 1 }]) },
  { title: "Impostor 'FreshMart' with a tampered Agent Card", expect: "denied", run: (s) => s.kit.purchase(s.fakeUrl, [{ sku: "bread", qty: 1 }]) },
  { title: "Agent whose owner is under 18 tries to buy wine", expect: "denied", run: (s) => s.teenAgent.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }]) },
  {
    title: "Anonymous script with no badge tries to order",
    expect: "http403",
    run: async (s) => {
      const r = await fetch(new URL("/orders", s.shopUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "X-SIGNET-AGENT": "NotARealBadge123", "X-SIGNET-NONCE": "abc" },
        body: JSON.stringify({ items: [{ sku: "bread", qty: 1 }] }),
      });
      return { status: "http", code: r.status, body: await r.json() };
    },
  },
];

/** Ada presses Stop: her CIS-4 registry revokes Kit's credential; the next purchase is refused. */
export const STOP_STEP: Step = {
  title: "Owner presses Stop: mandate credential revoked on chain mid-session",
  expect: "denied",
  run: async (s) => {
    s.stopKit();
    return s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
  },
};

/** Clearing: FreshMart hands over one egg box short; Kit spots it, Ada approves the complaint, FreshMart refunds. */
export const SHORT_DELIVERY_STEP: Step = {
  title: "Short delivery: 2 egg boxes paid, 1 delivered; owner complains, merchant refunds",
  expect: "refunded",
  run: async (s) => {
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    if (o.status !== "paid") return o;
    return s.kit.settleDelivery(o.receipt.orderId);
  },
};
