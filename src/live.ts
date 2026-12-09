import { CcdSignerCli, CcdSignerMcp, ccdSignerAccount } from "./concordium/ccd-signer.js";
import { reviewed, type ReviewingSigner } from "./concordium/reviewed-signer.js";
import { AuditLedger } from "./core/ledger.js";
import { loadSignedMandate } from "./core/mandate-file.js";
import { externalAgentId, externalPublicKey, type ExternalKey } from "./core/external-agent.js";
import { strongFor, TerminalConsent, WalletConsent } from "./core/consent.js";
import { WalletAttributeProver, type CompanyProof } from "./core/proofs.js";
import { BrowserWalletPage } from "./owner/wallet-page.js";
import type { ConsentProvider, PresentationWallet } from "./core/types.js";
import type { Order } from "./core/protocol.js";
import { SignetBuyer } from "./buyer/agent.js";
import { createMerchantApp, type CatalogItem } from "./seller/merchant.js";
import { checkOwnIdentity } from "./seller/console.js";
import { ConcordiumAccountProver, ConcordiumAccountVerifier } from "./concordium/account.js";
import { ConcordiumAnchorSink } from "./concordium/anchor.js";
import { ConcordiumChainReader, ConcordiumSpendReader } from "./concordium/chain.js";
import { DnsDomainVerifier } from "./concordium/domain.js";
import type { SignedDirectory } from "./core/directory.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { grpcClient, loadConfig, loadWalletExport, type LoadedAccount } from "./concordium/config.js";
import { ConcordiumPresentationChecker, ConcordiumProofRequester } from "./concordium/proofs.js";
import { ConcordiumRail, ccdTransferWithMemo, pltTransferWithMemo } from "./concordium/rail.js";
import { loadAsset } from "./concordium/asset.js";
import { AccountAddress, buildBasicAccountSigner, TransactionExpiry, TransactionHash } from "@concordium/web-sdk";
import { randomBytes } from "node:crypto";
import type { PaymentRail } from "./core/types.js";
import { Transaction } from "@concordium/web-sdk/transactions";
import { ConcordiumRegistry } from "./concordium/registry.js";
import { ConcordiumCredentialReader } from "./concordium/credential.js";
import { GrpcExternalKeyReader } from "./concordium/cis8.js";
import { generateHolderKey, type HolderKey } from "./core/credential.js";
import { LogPublisher } from "./core/witness.js";
import { exportAp2 } from "./core/ap2.js";
import type { Mandate } from "./core/mandate.js";
import { noteTrouble } from "./core/health.js";

/**
 * Wires Signet to Concordium testnet from environment variables (see .env.example).
 * Every adapter here is the real one: hosted Agent Registry MCP + gRPC for badges and identity
 * providers, @x402/concordium for sponsored PLT payments, RegisterData for anchors.
 */
function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name} (see .env.example)`);
  return v;
}

/** Signed directory written by `npm run directory:build`; refuses to start without one (fail closed). */
function loadDirectory() {
  const path = process.env.DIRECTORY_FILE ?? "out/directory.json";
  let listings: SignedDirectory;
  try {
    listings = JSON.parse(readFileSync(path, "utf8")) as SignedDirectory;
  } catch (e) {
    throw new Error(`cannot read merchant directory ${path} (${(e as Error).message}); run \`npm run directory:build\``);
  }
  return { listings, operator: need("DIRECTORY_OPERATOR"), domains: new DnsDomainVerifier(), allowLoopbackEndpoints: process.env.SIGNET_ALLOW_LOOPBACK_ENDPOINTS === "1" };
}

const indices = (v: string | undefined, dflt: number[]) => (v ? v.split(",").filter(Boolean).map(Number) : dflt);

/**
 * Identity providers whose identities count as companies for the company proof. Global FinReg's index
 * differs by network (read from chain, 17 Nov 2026): 3 on mainnet, 4 on testnet. BUSINESS_IDP_INDICES overrides.
 */
export const GLOBAL_FINREG_IDP = { mainnet: 3, testnet: 4 } as const;
export const businessIssuers = (network: keyof typeof GLOBAL_FINREG_IDP, env: Record<string, string | undefined> = process.env) =>
  indices(env.BUSINESS_IDP_INDICES, [GLOBAL_FINREG_IDP[network]]);

/**
 * External (EVM) agent (SIGNET_EXTERNAL_AGENT=1): the agent is its Ethereum key, not a badge. Its id is the
 * key's CAIP-10 account, its mandate is the one `npm run external-agent -- mandate` had the owner sign, and
 * it signs every order with the key; merchants check the key's CIS-8 binding to the owner on chain.
 * The key file is checked (private matches public) and never printed.
 */
function externalAgent(force?: boolean): { id: string; key: ExternalKey; privateKey: string } | undefined {
  if (!(force ?? process.env.SIGNET_EXTERNAL_AGENT === "1")) return undefined;
  const path = process.env.EXTERNAL_AGENT_KEY_FILE ?? "keys/external-agent.json";
  const k = JSON.parse(readFileSync(path, "utf8")) as ExternalKey & { privateKey: string };
  if (externalPublicKey(k.privateKey, k.keyType) !== k.publicKey) throw new Error(`${path}: private key does not match its public key`);
  const key: ExternalKey = { namespace: k.namespace, keyType: k.keyType, publicKey: k.publicKey };
  return { id: externalAgentId(key), key, privateKey: k.privateKey };
}

/**
 * Before a live run whose agent key is in ccd-signer: a person unlocks it now. At a terminal the signer's own
 * password prompt appears right here (the password goes to ccd-config-manager, never to Signet); otherwise the
 * unlock command is printed and the run waits (CCD_SIGNER_UNLOCK_WAIT_SECONDS). Still locked: refuse to start.
 */
export async function unlockAgentKey(agentKey: ReviewingSigner | undefined, o: { interactive?: boolean; log?: (s: string) => void } = {}) {
  if (!agentKey?.prepare) return;
  const log = o.log ?? ((s: string) => console.error(s));
  const interactive = o.interactive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const now = await agentKey.status?.();
  if (now?.state === "unlocked") {
    log("Agent key: in ccd-signer, unlocked.");
    return;
  }
  if (interactive) log("Agent key: in ccd-signer, locked. Enter the signer storage password to unlock it for this run (it goes to ccd-signer, not Signet).");
  const s = await agentKey.prepare({
    interactive,
    waitMs: Number(process.env.CCD_SIGNER_UNLOCK_WAIT_SECONDS ?? 300) * 1000,
    onWaiting: (cmd) => log(`Agent key: in ccd-signer, locked. Unlock it from another terminal (waiting):\n  ${cmd}`),
    // CCD Agent Kit 0.0.1 reports a wrong storage password as "unlock failed: invalid-json".
    onStillLocked: () => log("Agent key: still locked. If the signer said \"invalid-json\", the password was wrong (the kit words it that way)."),
  });
  if (s.state === "locked") throw new Error("the agent's key in ccd-signer is still locked; nothing was signed");
  log(`Agent key: in ccd-signer, ${s.state === "unlocked" ? "unlocked" : "state unknown (signing will tell)"}.`);
}

/** Whether this machine has an external agent set up: its key file and the mandate the owner signed for it. */
export function externalAgentReady(): boolean {
  return existsSync(process.env.EXTERNAL_AGENT_KEY_FILE ?? "keys/external-agent.json") && existsSync(process.env.EXTERNAL_MANDATE_FILE ?? "out/external-mandate.signed.json");
}

/**
 * `external`: run as the external (EVM-key) agent whatever SIGNET_EXTERNAL_AGENT says. `agent`: pay from this
 * already-loaded account (e.g. Kit's, already unlocked in ccd-signer) instead of loading the agent account again.
 */
export function liveBuyer(opts: { consent?: ConsentProvider; ledgerFile?: string; wallet?: PresentationWallet; external?: boolean; agent?: LoadedAccount } = {}) {
  const cfg = loadConfig();
  const grpc = grpcClient(cfg);
  // AGENT_SIGNER=ccd-signer: the agent's key stays in Concordium's ccd-signer (CCD Agent Kit), unlocked by a
  // person; Signet holds only the address and shows the signer every transaction and message it signs.
  const agent =
    opts.agent ??
    (process.env.AGENT_SIGNER === "ccd-signer"
      ? ccdSignerAccount(
          need("AGENT_ACCOUNT"),
          grpc,
          // MCP (default): one running signer a person unlocks once. CLI: per call, e.g. a YubiKey unlocked once.
          process.env.CCD_SIGNER_TRANSPORT === "cli"
            ? new CcdSignerCli({ network: cfg.network, bin: process.env.CCD_SIGNER_BIN, key: process.env.CCD_SIGNER_KEY })
            : new CcdSignerMcp({
                network: cfg.network,
                bin: process.env.CCD_SIGNER_MCP_BIN,
                key: process.env.CCD_SIGNER_KEY,
                onReady: (s) => console.error(`ccd-signer: ${s.replace(/\s+/g, " ").slice(0, 400)}`),
                // Each signer process starts locked: wait for a person to unlock it (nothing is signed meanwhile).
                unlockWaitMs: Number(process.env.CCD_SIGNER_UNLOCK_WAIT_SECONDS ?? 300) * 1000,
                onLocked: (cmd) => console.error(`ccd-signer is locked. A person unlocks it from another terminal:\n  ${cmd}`),
              }),
        )
      : loadWalletExport(need("AGENT_WALLET_FILE")));
  const sponsor = process.env.ANCHOR_SPONSOR_WALLET_FILE ? loadWalletExport(process.env.ANCHOR_SPONSOR_WALLET_FILE) : undefined;
  const ext = externalAgent(opts.external);
  const badge = ext ? ext.id : need("AGENT_BADGE");
  // Signed by the owner with `npm run mandate:sign`; its hash must be the badge's `signet.mandate` metadata.
  // External agent: signed with `npm run external-agent -- mandate`; its hash is in the key's CIS-8 registration.
  const mandate = loadSignedMandate(ext ? (process.env.EXTERNAL_MANDATE_FILE ?? "out/external-mandate.signed.json") : (process.env.SIGNED_MANDATE_FILE ?? "out/mandate.signed.json"), badge);
  if (ext && mandate.mandate.external?.publicKey !== ext.key.publicKey) throw new Error("the external mandate names another key than EXTERNAL_AGENT_KEY_FILE");
  // Optional: the owner's key, so a "y" at the terminal is a signed approval merchants can verify.
  // Without it, orders that need approval are refused by merchants (fail closed) until ID App approval lands.
  const owner = process.env.OWNER_WALLET_FILE ? loadWalletExport(process.env.OWNER_WALLET_FILE) : undefined;
  const ledger = new AuditLedger(opts.ledgerFile ?? process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl");
  const directory = loadDirectory();
  const agentProver = new ConcordiumAccountProver(agent);
  // The owner answers approvals and age requests in their Concordium Browser Wallet, on a local page.
  // or, inside the one app, through the owner page itself.
  const ownerPage: PresentationWallet = opts.wallet ?? new BrowserWalletPage({ port: Number(process.env.OWNER_PAGE_PORT ?? 4031) });
  const ownerIssuers = indices(process.env.OWNER_IDPS, [0, 1, 2, 3, 4, 5]);
  // Approval requests are anchored on chain (CCDVRA). They are the owner's, so the owner's account sends them
  // when its key is here; otherwise the agent's, and the agent then counts them in its spend proof.
  // Strong cases (over the day's limit, a category the owner wants to be asked about, a split purchase) also
  // need a verified person to confirm in the Concordium ID app. SIGNET_STRONG_APPROVALS=0 turns that off.
  // A big purchase (more than twice the one-payment limit) is a strong case too: an owner-side rule, not in the mandate.
  const strong = process.env.SIGNET_STRONG_APPROVALS === "0" ? undefined : { checker: new ConcordiumPresentationChecker(cfg, grpc), when: strongFor(mandate.mandate) };
  const walletConsent = new WalletConsent(new ConcordiumProofRequester(cfg, grpc, sponsor ?? owner ?? agent), ownerPage, { issuers: ownerIssuers, strong });
  const consent = opts.consent ?? (process.env.OWNER_APPROVAL === "wallet" ? walletConsent : new TerminalConsent(owner ? new ConcordiumAccountProver(owner) : undefined));
  const buyer = new SignetBuyer({
    badge,
    mandate,
    prover: agentProver,
    // Verify & Pay: the merchant's order-bound age request goes to the owner's wallet (after the agent
    // checked it asks for the age range only); the proof is about the mandate owner's account.
    attributes: new WalletAttributeProver(ownerPage, mandate.mandate.owner),
    rail: new ConcordiumRail(cfg, { payer: agent }),
    registry: new ConcordiumRegistry(cfg, grpc),
    verifier: new ConcordiumAccountVerifier(grpc),
    consent,
    ledger,
    directory,
    // AP2 interop (SIGNET_AP2=1): today's open payment mandate, issued by the owner's CIS-4 registry key for
    // the merchants in the signed directory; the agent closes it for each payment within the limits.
    ap2: process.env.SIGNET_AP2 === "1" && mandate.mandate.credential ? ap2Opener(mandate.mandate, cfg.network, directory.listings) : undefined,
    proofs: { checker: new ConcordiumPresentationChecker(cfg, grpc), businessIssuers: businessIssuers(cfg.network), requireCompanyProof: process.env.SIGNET_REQUIRE_COMPANY_PROOF === "1" },
    // The mandate's CIS-4 credential: check our own status before shopping; sign each order with the holder key.
    credential: mandate.mandate.credential ? { reader: new ConcordiumCredentialReader(grpc), holderPrivateKey: loadHolderKey()?.privateKey } : undefined,
    spendReader: new ConcordiumSpendReader(cfg, grpc),
    ...(ext ? { external: { privateKey: ext.privateKey, reader: new GrpcExternalKeyReader(grpc, cfg.externalKeyRegistry, cfg.caip2) } } : {}),
    // Delegation anchors: RegisterData sent by the agent's own account (the sponsor, if any, pays the fee).
    anchor: new ConcordiumAnchorSink(cfg, grpc, agent, sponsor),
    logs: process.env.WITNESS_VKEYS ? { witnessVkeys: process.env.WITNESS_VKEYS.split(",").map((v) => v.trim()), requireWitness: process.env.SIGNET_REQUIRE_WITNESS === "1" } : undefined,
  });
  // Kit and the owner's external agent pay from one account: each spend proof must also list the other's
  // transactions (merchants require every transaction the account sent). One process sharing both live
  // ledgers (the app) calls sharePayerWith itself; a lone run reads the other's ledger as it is now.
  const otherLedger = ext ? (process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl") : (process.env.EXTERNAL_AGENT_LEDGER_FILE ?? "out/external-agent-ledger.jsonl");
  if (otherLedger !== (opts.ledgerFile ?? process.env.AGENT_LEDGER_FILE ?? "out/agent-ledger.jsonl") && existsSync(otherLedger)) buyer.sharePayerWith(new AuditLedger(otherLedger));
  return { cfg, grpc, agent, buyer, ledger, badge, mandate, directory: directory.listings, prover: agentProver, ownerPage, agentKey: reviewed(agent.signer)?.signer, anchorSink: new ConcordiumAnchorSink(cfg, grpc, agent, sponsor), chain: new ConcordiumChainReader(cfg, grpc), registry: new ConcordiumRegistry(cfg, grpc), verifier: new ConcordiumAccountVerifier(grpc) };
}

export function liveMerchant(catalog: CatalogItem[], opts: { ledgerFile?: string; deliver?: (order: Order) => { sku: string; qty: number }[] } = {}) {
  const cfg = loadConfig();
  const grpc = grpcClient(cfg);
  const merchant = loadWalletExport(need("MERCHANT_WALLET_FILE"));
  // Optional pay wallet (the badge's agentWallet): receives payments and sends refunds, e.g. an account on a
  // stablecoin's allow list, while the verified business (MERCHANT_WALLET_FILE, the badge owner) signs.
  const pay = process.env.MERCHANT_PAY_WALLET_FILE ? loadWalletExport(process.env.MERCHANT_PAY_WALLET_FILE) : merchant;
  const facilitator = process.env.FACILITATOR_WALLET_FILE ? loadWalletExport(process.env.FACILITATOR_WALLET_FILE) : merchant;
  const badge = need("MERCHANT_BADGE");
  const ledger = new AuditLedger(opts.ledgerFile ?? process.env.MERCHANT_LEDGER_FILE ?? "out/merchant-ledger.jsonl");
  const ageIssuers = indices(process.env.AGE_PROOF_IDPS, [0, 1, 2, 3, 4, 5]);
  const companyFile = process.env.COMPANY_PROOF_FILE ?? "out/company-proof.json";
  const companyProof = existsSync(companyFile) ? (JSON.parse(readFileSync(companyFile, "utf8")) as CompanyProof) : undefined;
  const app = createMerchantApp({
    name: process.env.MERCHANT_NAME ?? "FreshMart",
    domain: process.env.MERCHANT_DOMAIN,
    badge,
    payTo: pay.address,
    asset: cfg.asset,
    catalog,
    prover: new ConcordiumAccountProver(merchant),
    rail: new ConcordiumRail(cfg, { facilitator }),
    registry: new ConcordiumRegistry(cfg, grpc),
    verifier: new ConcordiumAccountVerifier(grpc),
    stateFile: process.env.MERCHANT_STATE_FILE ?? "out/merchant-state.json",
    // Age requests (CCDVRA) and checks with audit anchors (CCDVAA), paid by the merchant.
    proofs: { requester: new ConcordiumProofRequester(cfg, grpc, merchant), checker: new ConcordiumPresentationChecker(cfg, grpc, merchant), ageIssuers },
    companyProof,
    // Kill switch: credentials named by a mandate are read from chain before every settlement.
    credentials: { reader: new ConcordiumCredentialReader(grpc), require: process.env.SIGNET_REQUIRE_CREDENTIAL === "1" },
    // External (EVM) agents: their key's CIS-8 binding to the mandate owner is read from chain on every payment.
    external: process.env.SIGNET_EXTERNAL_AGENTS === "1" ? { reader: new GrpcExternalKeyReader(grpc, cfg.externalKeyRegistry, cfg.caip2) } : undefined,
    // Shared budget counter: for mandates with spendFrom, the agent's spending is computed from chain.
    spend: new ConcordiumSpendReader(cfg, grpc),
    // Witnessed log: C2SP checkpoints of this ledger, cosigned by WITNESS_URL, hash anchored by the merchant.
    log: merchantLog(ledger, new ConcordiumAnchorSink(cfg, grpc, merchant)),
    // Clearing: promise in each offer; refunds are transfers from the merchant with memo signet-refund:<orderHash>.
    ap2: process.env.SIGNET_AP2 === "1" ? { require: process.env.SIGNET_AP2_REQUIRE === "1" } : undefined,
    clearing: process.env.SIGNET_CLEARING === "1" ? { refund: liveRefund(cfg, grpc, pay), arbiter: process.env.CLEARING_ARBITER || undefined, deliver: opts.deliver ?? demoShortDelivery(process.env.SIGNET_DEMO_SHORT_SKU) } : undefined,
    ledger,
    // A payment whose settlement outcome was unknown is completed once the chain shows it (reconcile).
    chain: new ConcordiumChainReader(cfg, grpc),
  });
  const name = process.env.MERCHANT_NAME ?? "FreshMart";
  const domain = process.env.MERCHANT_DOMAIN;
  // For the merchant console: its own badge and company proof, checked as a buyer checks them (read only, no anchor).
  const identity = () => checkOwnIdentity(badge, new ConcordiumRegistry(cfg, grpc), { proof: companyProof, checker: new ConcordiumPresentationChecker(cfg, grpc), businessIssuers: businessIssuers(cfg.network) });
  // accounts: who may sign in to the merchant console (the verified business and its pay wallet).
  return { cfg, app, ledger, badge, name, domain, identity, accounts: [...new Set([merchant.address, pay.address])], verifier: new ConcordiumAccountVerifier(grpc), anchorSink: new ConcordiumAnchorSink(cfg, grpc, merchant) };
}

/**
 * Demo only: a lookalike FreshMart on this machine. Same name, domain, badge and prices as the real shop, but
 * it asks to be paid to its own account and can only sign as that account, as a cloned site would. It touches
 * nothing on chain (reads only) and can never take money: its rail refuses every payment. The agent should
 * refuse it before signing anything; the owner page's "lookalike" task shows that live.
 */
export function lookalikeMerchant(catalog: CatalogItem[]) {
  const cfg = loadConfig();
  const grpc = grpcClient(cfg);
  const key = randomBytes(32).toString("hex");
  const accountAddress = AccountAddress.fromBuffer(new Uint8Array(randomBytes(32)).buffer);
  const fake: LoadedAccount = { address: accountAddress.address, accountAddress, signer: buildBasicAccountSigner(key), privateKeyHex: key };
  const real = new ConcordiumRail(cfg, { facilitator: fake });
  const rail: PaymentRail = {
    network: real.network,
    requirements: (i) => real.requirements(i),
    createPayment: () => Promise.reject(new Error("the lookalike shop does not buy")),
    verify: async () => ({ isValid: false, invalidReason: "lookalike_shop" }) as Awaited<ReturnType<PaymentRail["verify"]>>,
    settle: () => Promise.reject(new Error("the lookalike shop never settles")),
  };
  const app = createMerchantApp({
    name: process.env.MERCHANT_NAME ?? "FreshMart",
    domain: process.env.MERCHANT_DOMAIN,
    badge: need("MERCHANT_BADGE"),
    payTo: fake.address,
    asset: cfg.asset,
    catalog,
    prover: new ConcordiumAccountProver(fake),
    rail,
    registry: new ConcordiumRegistry(cfg, grpc),
    verifier: new ConcordiumAccountVerifier(grpc),
    ledger: new AuditLedger(),
  });
  return { app, payTo: fake.address };
}

/**
 * Demo only: hand over one unit fewer of `sku` than ordered, so a live run can show clearing (the merchant's
 * own signed note records the shortfall, the owner approves a complaint, the merchant refunds). Off unless
 * SIGNET_DEMO_SHORT_SKU is set.
 */
export function demoShortDelivery(sku: string | undefined) {
  if (!sku) return undefined;
  return (order: Order) => order.lines.map((l) => ({ sku: l.sku, qty: l.sku === sku ? Math.max(0, l.qty - 1) : l.qty }));
}

/** Issues today's AP2 open payment mandate with the registry's issuer key (keys/credential-issuer.json). */
function ap2Opener(m: Mandate, network: "testnet" | "mainnet", listings: SignedDirectory) {
  const f = process.env.CREDENTIAL_ISSUER_KEY_FILE ?? "keys/credential-issuer.json";
  if (!existsSync(f)) return undefined;
  const issuer = JSON.parse(readFileSync(f, "utf8")) as HolderKey;
  const payees = listings.directory.listings.map((l) => ({ id: l.listing.badge, name: l.listing.brand, website: `https://${l.listing.domain}` }));
  return { openPayment: () => exportAp2(m, { network, issuerSeed: issuer.privateKey, payees }).payment };
}

/** The agent's CIS-4 holder key (keys/agent-holder.json from `npm run credential -- holder`), if present. */
function loadHolderKey(): HolderKey | undefined {
  const f = process.env.AGENT_HOLDER_KEY_FILE ?? "keys/agent-holder.json";
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as HolderKey) : undefined;
}

/** The merchant's log publisher (log key in MERCHANT_LOG_KEY_FILE, created on first use) and its witness. */
function merchantLog(ledger: AuditLedger, anchor: ConcordiumAnchorSink) {
  const keyFile = process.env.MERCHANT_LOG_KEY_FILE ?? "keys/merchant-log.json";
  if (!existsSync(keyFile)) writeFileSync(keyFile, JSON.stringify(generateHolderKey(), null, 2) + "\n", { mode: 0o600 });
  const key = JSON.parse(readFileSync(keyFile, "utf8")) as HolderKey;
  const origin = process.env.MERCHANT_LOG_ORIGIN ?? `${process.env.MERCHANT_DOMAIN ?? "freshmart.local"}/signet-log`;
  const publisher = new LogPublisher(origin, key.privateKey, ledger);
  const url = process.env.WITNESS_URL;
  const witness = url
    ? async (body: string) => {
        const r = await fetch(new URL("/add-checkpoint", url), { method: "POST", body, signal: AbortSignal.timeout(10_000) }).catch((e) => {
          noteTrouble("witness", String((e as Error).name ?? "unreachable"));
          throw e;
        });
        if (r.status >= 500 || r.status === 429) noteTrouble("witness", `HTTP ${r.status}`);
        return { status: r.status, body: await r.text(), contentType: r.headers.get("content-type") ?? undefined };
      }
    : undefined;
  return { publisher, witness, anchor: process.env.SIGNET_ANCHOR_CHECKPOINTS === "1" ? anchor : undefined };
}

/** Refund: the merchant sends `amount` back to the payer with the refund memo, and waits for finality. */
function liveRefund(cfg: ReturnType<typeof loadConfig>, grpc: ReturnType<typeof grpcClient>, merchant: ReturnType<typeof loadWalletExport>) {
  return async (to: string, amount: bigint, asset: string, memo: string): Promise<string> => {
    const info = await loadAsset(grpc, asset);
    const { nonce } = await grpc.getNextAccountNonce(merchant.accountAddress);
    const meta = { sender: merchant.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) };
    const signed =
      info.kind === "ccd"
        ? await Transaction.sign(ccdTransferWithMemo(to, amount.toString(), memo).addMetadata(meta).build(), merchant.signer)
        : await Transaction.sign(pltTransferWithMemo(to, amount.toString(), asset, info.decimals, memo).addMetadata(meta).build(), merchant.signer);
    const hash = await grpc.sendTransaction(Transaction.finalize(signed));
    await grpc.waitForTransactionFinalization(hash, 90_000);
    return TransactionHash.toHexString(hash);
  };
}
