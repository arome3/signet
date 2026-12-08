import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import express, { type Request, type Response } from "express";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { hashOf, randomHex } from "../core/canonical.js";
import { orderMemo } from "../core/memo.js";
import { type BadgeProof, type Challenge, checkBadgeProof, decodeHeader, encodeHeader, newChallenge, proveBadge } from "../core/challenge.js";
import { checkApproval, checkApprovals } from "../core/consent.js";
import { signAs, verifySigned } from "../core/signing.js";
import { ageSpec, checkAgePresentation, type CompanyProof } from "../core/proofs.js";
import type { Listing } from "../core/directory.js";
import type { AuditLedger } from "../core/ledger.js";
import { checkSignedMandate, checkSpend, evaluateMandate, type MandateEvaluation } from "../core/mandate.js";
import { checkHolderProof, checkMandateCredential, type CredentialRegistryReader } from "../core/credential.js";
import { checkSpendProof, type SpendChainReader } from "../core/spendproof.js";
import { checkDelegationChain, delegationHash, evaluateChain, reservations } from "../core/delegation.js";
import { computeTrackRecord, signTrackRecord } from "../core/trackrecord.js";
import { bondSpec, type LockBook } from "../core/bond.js";
import { HOLD_SCHEME } from "../core/hold.js";
import { isSettlementUnknown, SETTLEMENT_UNKNOWN } from "../core/settlement.js";
import { evmSpend, sameAddress, type EvmSpendReader, type EvmWalletReader } from "../core/evm.js";
import { MAX_ROUNDS, merchantAnswer, type SignedCounter } from "../core/negotiation.js";
import type { OrderPromise } from "../core/clearing.js";

/** The earliest expiry a pay-on-delivery lock may have: delivery deadline plus the appeal window. */
const holdUntil = (p: OrderPromise) => Date.parse(p.deliverBy) + p.appealSeconds * 1000;
import { ap2Currency, toMinor, verifyAp2Payment } from "../core/ap2.js";
import { verifyRequest } from "../core/httpsig.js";
import type { LogPublisher, WitnessResponse } from "../core/witness.js";
import { OFFER_RECEIPT, signOffer, signReceiptArtifact } from "../core/offerreceipt.js";
import { complaintHash, deliveryShortfall, finality, refundMemo, type ClearingRecord, type ClearingState, type Complaint, type DeliveryNote, type Resolution, type SignedResolution } from "../core/clearing.js";
import type { AnchorSink } from "../core/anchor.js";
import { H, type DigitalDelivery, type MandateHeader, type Order, type OrderLine, type Receipt, type SignetOffer } from "../core/protocol.js";
import { buildReceiptProof, signReceipt } from "../core/receipt.js";
import { inclusionProof as tlogInclusion } from "../core/tlog.js";
import type { TrustBundle } from "../core/trustcard.js";
import { MerchantStore, type Pending } from "./store.js";
import type { AccountProver, AccountVerifier, AgentRegistry, AttributeProof, AttributeVerifier, BadgeVerdict, ChainReader, ConsentResult, PaymentRail, PresentationChecker, ProofRequester } from "../core/types.js";
import { checkExternalAuthority, externalAddress, externalAgentId, externalVerdict, isExternalAgentId, keyOf, type ExternalKey, type ExternalKeyReader } from "../core/external-agent.js";

export interface CatalogItem {
  sku: string;
  name: string;
  unitPrice: bigint;
  category: string;
  /** Minimum age of the buyer's accountable owner. */
  ageRestricted?: number;
  /** Sold per use in a session (needs clearing.holds): the ordered quantity is a cap, only what is used is paid. */
  metered?: boolean;
  /**
   * Paid access to the merchant's own routes (`paywall(sku)`): each unit bought is one request through a
   * route protected with this sku. The paying agent gets a secret in the /pay response (never in the receipt).
   */
  access?: boolean;
}

/** The merchant's directory listing for its catalog (sign it with signListing). */
export function catalogListing(m: { badge: string; name: string; domain: string; asset: string; catalog: CatalogItem[]; payTo?: Record<string, string> }, endpoint: string): Listing {
  return {
    v: 1,
    badge: m.badge,
    brand: m.name,
    domain: m.domain,
    endpoint,
    asset: m.asset,
    ...(m.payTo ? { payTo: m.payTo } : {}),
    items: m.catalog.map((c) => ({ sku: c.sku, name: c.name, unitPrice: c.unitPrice.toString(), category: c.category })),
    issuedAt: new Date().toISOString(),
  };
}

export interface SellerPolicy {
  /** Only serve agents whose badge owner was issued by an agent identity provider (Agent IDP). */
  requireAgentAccount: boolean;
  /** Accept buyers whose owner is a plain human/business account (cross-chain or classic badges). */
  allowHumanBackedAgents: boolean;
}

export interface SellerConfig {
  /** AP2 interop: verify AP2 closed payment mandates sent with payments within the limits; `require` refuses without one. */
  ap2?: { require?: boolean };
  /**
   * Digital goods: called once an order is paid; what it returns is handed to the buyer with the payment
   * response, signed (agent-to-agent commerce: data, API results, work products).
   */
  digital?: (order: Order, call?: number) => unknown | Promise<unknown>;
  name: string;
  domain?: string;
  badge: string;
  /** Account that receives funds; must be the badge owner or its agentWallet. */
  payTo: string;
  asset: string;
  catalog: CatalogItem[];
  prover: AccountProver;
  rail: PaymentRail;
  registry: AgentRegistry;
  verifier: AccountVerifier;
  /** Simulated attribute proofs (offline mock). Live merchants use `proofs` instead. */
  attributes?: AttributeVerifier;
  /**
   * CIS-4 mandate credentials (the kill switch). A mandate that names a credential is refused unless it is
   * Active on chain and the agent signed this order with its holder key; `require` also refuses mandates
   * without one.
   */
  credentials?: { reader: CredentialRegistryReader; require?: boolean; modules?: string[] };
  /**
   * External agents (core/external-agent.ts): accept agents identified by an EVM key bound to their owner in
   * this CIS-8 External Key Registry. Without it, CAIP-10 agent ids are refused, and so is any mandate that
   * names an external key (the binding cannot be checked: fail closed).
   */
  external?: { reader: ExternalKeyReader };
  /**
   * Witnessed transparency log: after each settlement the merchant signs a C2SP checkpoint of its ledger,
   * has the witness cosign it (only if it extends the last one) and, with `anchor`, anchors its hash.
   * Buyers fetch it at /.well-known/signet/checkpoint and check consistency with what they saw before.
   */
  log?: { publisher: LogPublisher; witness?: (body: string) => Promise<WitnessResponse>; anchor?: AnchorSink };
  /** Finalized-chain reads, to complete a payment whose settlement outcome was unknown (POST /orders/:id/reconcile). */
  chain?: ChainReader;
  /**
   * Clearing after payment (core/clearing.ts): each offer carries a promise; after capture the merchant
   * signs a delivery note; owner-approved complaints are refunded (when the merchant's own note shows the
   * shortfall) or go to the arbiter, whose signed ruling is final after the appeal window.
   */
  clearing?: {
    refund: (to: string, amount: bigint, asset: string, memo: string) => Promise<string>;
    /** Account of the human arbiter whose signed rulings settle contested complaints. */
    arbiter?: string;
    deliverWithinSeconds?: number;
    refundWindowSeconds?: number;
    appealSeconds?: number;
    /** What is actually delivered (default: exactly the order). The offline demo uses it to short-deliver. */
    deliver?: (order: Order) => { sku: string; qty: number }[];
    /**
     * Refund bonds (needs `arbiter`): right after each payment the merchant locks the refundable amount for
     * the buyer, payable only by the arbiter until the appeal window ends (core/bond.ts). Devnet locks live.
     */
    bond?: LockBook;
    /**
     * Pay on delivery (needs `arbiter` and a rail with the signet-hold scheme): the agent pays with a lock
     * payable only to this merchant, and captures from it what the signed delivery note says was delivered
     * (core/hold.ts). This book reads the agent's lock and releases what was not captured back to it.
     */
    holds?: LockBook;
    /**
     * Pay on delivery on an EVM chain (core/escrow.ts): the arbiter's escrow operator, named in every offer.
     * `holds` is then escrowHolds(...) and the rail asks for x402 auth-capture with this operator.
     */
    escrowOperator?: string;
  };
  /**
   * x402 offer-and-receipt: signs offers (402) and receipts (settlement) with this Ed25519 key. Publish
   * TXT `_controllers.<domain>` = controllerTxt(publicKey) so agents can check the key is the domain's.
   */
  offerKey?: { privateKey: string; publicKey: string };
  /**
   * Negotiation (core/negotiation.ts): signed counter-offers on a quote, up to maxRounds (default 3). Counters
   * at or above floorBps of the listed total are accepted; agreed prices are a discount on a new signed offer.
   */
  negotiation?: { floorBps: number; maxRounds?: number };
  /** Base (EVM rail): the chain's Transfer logs, to count an external agent's spending there (core/evm.ts). */
  evmSpend?: EvmSpendReader;
  /** Smart-wallet payers (mandate.external.wallet): reads the wallet's owners from chain (Safe getOwners). */
  evmWallets?: EvmWalletReader;
  /** Chain reads for spend proofs (mandates with `spendFrom`): spending computed from chain, not trusted. */
  spend?: SpendChainReader;
  ledger: AuditLedger;
  policy?: Partial<SellerPolicy>;
  /**
   * JSON file for order state, used payment signatures and spend received per agent (e.g.
   * out/merchant-state.json). Without it, state is in memory and a restart forgets paid orders.
   */
  stateFile?: string;
  /**
   * Concordium verifiable presentations: age requests bound to each order (Verify & Pay), checked
   * against the chain; owner approvals given in the owner's wallet. Without it, wallet approvals are
   * refused (fail closed) and age checks fall back to `attributes`.
   */
  proofs?: { requester: ProofRequester; checker: PresentationChecker; ageIssuers: number[] };
  /** The merchant's own company proof (legalName, legalCountry from a business IdP), served to buyers. */
  companyProof?: CompanyProof;
}

/** One order's clearing as the merchant holds it in memory (for its own console; never served to buyers). */
export interface ClearingView {
  record: ClearingRecord;
  order: Order;
  buyer: string;
  payer: string;
  paid: string;
  asset: string;
}

/** Read-only view of the merchant's in-memory state, for the merchant's own console. */
export interface MerchantView {
  /** Clearing records (delivery notes, complaints, bonds, resolutions), as copies; persisted with cfg.stateFile. */
  clearing(): ClearingView[];
  /** The latest checkpoint of the witnessed log, if the merchant publishes one. */
  log(): { origin: string; size: number; witnessed: boolean; anchorTx?: string } | undefined;
}

/**
 * Seller-side Signet as an Express app: quotes orders over x402, refuses agents that cannot prove
 * an accountable owner, checks age-restricted baskets with zero-knowledge attribute proofs, and
 * settles through the facilitator (sponsored Concordium transaction, so buyers never hold CCD).
 */
/**
 * Header bound for merchant servers. A payment the owner approved carries the anchored request and the ZK
 * presentation in X-SIGNET-CONSENT beside the x402 payment, badge proof and mandate; with an ID App proof that
 * passed Node's default of 16 KB (the first live ID App approval was refused with 431). Still bounded.
 */
export const MERCHANT_MAX_HEADER_BYTES = 64 * 1024;

/** Listen like `app.listen`, with the merchant's header bound; resolves once listening. */
export function listenMerchant(app: (req: IncomingMessage, res: ServerResponse) => void, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer({ maxHeaderSize: MERCHANT_MAX_HEADER_BYTES }, app);
    server.once("error", reject);
    server.listen(port, host, () => (server.off("error", reject), resolve(server)));
  });
}

export function createMerchantApp(cfg: SellerConfig) {
  const policy: SellerPolicy = { requireAgentAccount: false, allowHumanBackedAgents: true, ...cfg.policy };
  /** Orders, used payment signatures and spend received per agent; persisted when cfg.stateFile is set. */
  const store = new MerchantStore(cfg.stateFile);
  const pending = store.orders;
  const resourceUrlOf = (orderId: string) => `https://${cfg.domain ?? "localhost"}/orders/${orderId}/pay`;
  const app = express();
  app.use(express.json());

  /** Badge agents resolve through the CIS-8004 registry; external agents (CAIP-10 ids) through CIS-8, if accepted. */
  const buyerVerdict = async (id: string, key: ExternalKey | undefined): Promise<BadgeVerdict> => {
    if (!isExternalAgentId(id)) return cfg.registry.check(id);
    if (cfg.external) return externalVerdict(id, key, cfg.external.reader);
    return { badge: id, network: cfg.rail.network, found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: ["external_agents_not_accepted"] };
  };

  const reject = (res: Response, status: number, reasons: string[], orderId?: string, actor = cfg.badge) => {
    cfg.ledger.append({ type: "payment_rejected", actor, orderId, data: { reasons, by: cfg.badge } });
    res.status(status).json({ error: "signet_rejected", reasons });
  };

  app.get("/.well-known/signet-company", (_req, res) => {
    if (!cfg.companyProof) return res.status(404).json({ error: "no_company_proof" });
    res.json(cfg.companyProof);
  });

  // Witnessed log: publishing is serialized and never blocks or fails a payment.
  let logChain: Promise<unknown> = Promise.resolve();
  const publishLog = () => {
    const l = cfg.log;
    if (!l) return Promise.resolve();
    logChain = logChain.then(() => l.publisher.publish(l.witness, l.anchor)).catch(() => undefined);
    return logChain;
  };
  app.get("/.well-known/signet/checkpoint", async (_req, res) => {
    if (!cfg.log) return res.status(404).json({ error: "no_log" });
    if (!cfg.log.publisher.latest) await publishLog();
    await logChain;
    res.type("text/plain; charset=utf-8").send(cfg.log.publisher.latest?.note ?? "");
  });
  // The merchant's track record: counts from its own ledger, signed, pinned to its latest witnessed checkpoint.
  app.get("/.well-known/signet/track-record", async (_req, res) => {
    let pinnedTo: { size: number; rootHash: string; witnessed: boolean } | undefined;
    if (cfg.log) {
      if (!cfg.log.publisher.latest) await publishLog();
      await logChain;
      const l = cfg.log.publisher.latest;
      if (l) pinnedTo = { size: l.checkpoint.size, rootHash: l.checkpoint.root.toString("base64"), witnessed: l.witnessed };
    }
    res.json(await signTrackRecord(computeTrackRecord(cfg.ledger.all, cfg.badge, pinnedTo), cfg.prover));
  });
  app.get("/.well-known/signet/consistency", (req, res) => {
    if (!cfg.log) return res.status(404).json({ error: "no_log" });
    const from = Number(req.query.old);
    const to = Number(req.query.new);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > cfg.ledger.all.length) return res.status(400).json({ error: "bad_range" });
    res.type("text/plain; charset=utf-8").send(cfg.log.publisher.consistency(from, to).map((b) => b.toString("base64") + "\n").join(""));
  });

  app.get("/.well-known/signet", (_req, res) => {
    res.json({ merchant: cfg.name, badge: cfg.badge, asset: cfg.asset, network: cfg.rail.network, catalog: cfg.catalog.map((c) => ({ ...c, unitPrice: c.unitPrice.toString() })) });
  });

  /** Async handlers that throw become logged refusals (fail closed), never hung requests. */
  const guarded = (h: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      await h(req, res);
    } catch {
      const p = pending.get(String(req.params.id ?? ""));
      if (p?.state === "in_flight") {
        p.state = "rejected";
        store.save();
      }
      if (!res.headersSent) reject(res, 500, ["internal_error"], p?.order.id);
      else cfg.ledger.append({ type: "payment_rejected", actor: cfg.badge, orderId: p?.order.id, data: { reasons: ["internal_error_after_response"], by: cfg.badge } });
    }
  };

  /** Builds, records and sends a signed quote (402): first quotes and negotiated ones alike. */
  async function sendQuote(res: Response, q: { buyerBadge: string; buyerNonce: string; lines: OrderLine[]; total: bigint; ageOver?: number; metered: boolean; discount?: bigint; negotiation?: { round: number; ask: string; list: string } }) {
    const { buyerBadge, buyerNonce, lines, total, ageOver, metered, discount, negotiation } = q;
    const order: Order = {
      id: "ord_" + randomHex(6),
      merchant: cfg.badge,
      lines,
      total: (total - (discount ?? 0n)).toString(),
      ...(discount ? { discount: discount.toString() } : {}),
      asset: cfg.asset,
      categories: [...new Set(lines.map((l) => l.category))],
      createdAt: new Date().toISOString(),
      ...(cfg.clearing
        ? {
            promise: {
              deliverBy: new Date(Date.now() + (cfg.clearing.deliverWithinSeconds ?? 3600) * 1000).toISOString(),
              refundUntil: new Date(Date.now() + (cfg.clearing.refundWindowSeconds ?? 14 * 86400) * 1000).toISOString(),
              appealSeconds: cfg.clearing.appealSeconds ?? 7 * 86400,
              acceptance: "lines_and_quantities" as const,
              ...(cfg.clearing.arbiter ? { arbiter: cfg.clearing.arbiter } : {}),
              ...(cfg.clearing.holds && cfg.clearing.arbiter ? { payOnDelivery: true, ...(metered ? { metered: true } : {}), ...(cfg.clearing.escrowOperator ? { operator: cfg.clearing.escrowOperator } : {}) } : cfg.clearing.bond && cfg.clearing.arbiter ? { bonded: true } : {}),
            },
          }
        : {}),
    };
    const orderHash = hashOf(order);
    const session = "ses_" + randomHex(16);
    const challenge = newChallenge(cfg.badge, orderHash, { session });
    const merchantProof: BadgeProof = await proveBadge(cfg.badge, cfg.prover, newChallenge(buyerBadge, orderHash, { session, nonce: buyerNonce, ttlSeconds: 300 }));
    const pod = order.promise?.payOnDelivery && order.promise.arbiter ? { arbiter: order.promise.arbiter, until: holdUntil(order.promise), orderHash, refundUntil: Date.parse(order.promise.refundUntil) } : undefined;
    const requirements = await cfg.rail.requirements({ payTo: cfg.payTo, asset: cfg.asset, amount: total - (discount ?? 0n), memo: orderMemo(orderHash), ...(pod ? { hold: pod } : {}) });
    const ageRequest = ageOver && cfg.proofs ? await cfg.proofs.requester.create(ageSpec(ageOver, orderHash, cfg.proofs.ageIssuers)) : undefined;
    pending.set(order.id, { state: "quoted", order, orderHash, session, challenge, requirements, buyerBadge, ageOver, ageRequest, merchantProof, ...(negotiation ? { negotiation } : {}) });
    store.save();
  
    const offer: SignetOffer = {
      merchant: { badge: cfg.badge, name: cfg.name, domain: cfg.domain },
      order,
      orderHash,
      session,
      merchantProof,
      challenge,
      requires: { ageOver, ageRequest, agentAccount: policy.requireAgentAccount },
      ...(cfg.negotiation && !metered ? { negotiable: { maxRounds: cfg.negotiation.maxRounds ?? MAX_ROUNDS } } : {}),
    };
    const pr: PaymentRequired = {
      x402Version: 2,
      resource: { url: `/orders/${order.id}/pay`, description: `${cfg.name} order ${order.id}`, mimeType: "application/json" },
      accepts: [requirements],
      extensions: {
        signet: offer,
        // x402 http-message-signatures extension: agents sign /pay with RFC 9421 (Web Bot Auth profile),
        // keyed by their mandate credential's holder key, which merchants resolve from chain.
        "http-message-signatures": { info: { registrationUrl: `https://${cfg.domain ?? "localhost"}/.well-known/signet`, signatureSchemes: ["ed25519"], tags: ["web-bot-auth"] } },
        // x402 offer-and-receipt: the offer signed with a key the domain's _controllers TXT authorises.
        ...(cfg.offerKey
          ? { [OFFER_RECEIPT]: { info: { offers: [signOffer({ version: 1, resourceUrl: resourceUrlOf(order.id), scheme: requirements.scheme, network: requirements.network, asset: requirements.asset, payTo: requirements.payTo, amount: requirements.amount, validUntil: challenge.exp }, cfg.offerKey.privateKey, cfg.offerKey.publicKey)] } } }
          : {}),
      },
    };
    cfg.ledger.append({ type: "request", actor: cfg.badge, orderId: order.id, data: { buyer: buyerBadge, session, total: order.total, asset: order.asset, categories: order.categories, ageOver, ...(discount ? { discount: discount.toString(), negotiated: true } : {}) }, privateRecord: order });
    res.status(402).setHeader(H.paymentRequired, encodePaymentRequiredHeader(pr)).json({ error: "payment_required", orderId: order.id });
  }

  app.post("/orders", guarded(async (req: Request, res: Response) => {
    const buyerBadge = req.header(H.agent);
    const buyerNonce = req.header(H.nonce);
    if (!buyerBadge || !buyerNonce) return reject(res, 401, ["missing_agent_badge_or_nonce"]);

    // Gate before quoting: unaccountable agents are never asked to pay.
    const verdict = await buyerVerdict(buyerBadge, decodeHeader<ExternalKey>(req.header(H.externalKey)));
    const issues = [...verdict.issues];
    if (!verdict.verified) issues.push("buyer_not_verified");
    if (policy.requireAgentAccount && verdict.ownerKind !== "agent") issues.push("buyer_not_agent_account");
    if (!policy.allowHumanBackedAgents && verdict.ownerKind !== "agent") issues.push("human_backed_agents_not_accepted");
    cfg.ledger.append({ type: "counterparty_check", actor: cfg.badge, data: { badge: buyerBadge, ok: issues.length === 0, ownerKind: verdict.ownerKind, identityProvider: verdict.identityProvider, issues } });
    if (issues.length) return reject(res, 403, issues);

    const items = (req.body?.items ?? []) as { sku: string; qty: number }[];
    const lines: OrderLine[] = [];
    let total = 0n;
    let ageOver: number | undefined;
    for (const it of items) {
      const c = cfg.catalog.find((x) => x.sku === it.sku);
      if (!c || !Number.isInteger(it.qty) || it.qty < 1) return reject(res, 400, [`bad_item:${it.sku}`]);
      lines.push({ sku: c.sku, name: c.name, qty: it.qty, unitPrice: c.unitPrice.toString(), category: c.category });
      total += c.unitPrice * BigInt(it.qty);
      if (c.ageRestricted) ageOver = Math.max(ageOver ?? 0, c.ageRestricted);
    }
    if (!lines.length) return reject(res, 400, ["empty_order"]);
    // A metered item is sold in a session of its own: one line, its quantity the cap, paid on delivery.
    const metered = lines.some((l) => cfg.catalog.find((x) => x.sku === l.sku)?.metered);
    if (metered && (lines.length !== 1 || !cfg.clearing?.holds || !cfg.clearing.arbiter)) return reject(res, 400, ["metered_needs_own_order_and_holds"]);

    await sendQuote(res, { buyerBadge, buyerNonce, lines, total, ageOver, metered });
  }));

  // A signed counter-offer on a quote (core/negotiation.ts). The quote stays payable at its price until a
  // new offer replaces it; an agreed or final price comes back as a new signed offer (402) with a discount.
  app.post("/orders/:id/counter", guarded(async (req: Request, res: Response) => {
    if (!cfg.negotiation) return reject(res, 404, ["no_negotiation"]);
    const p = pending.get(req.params.id);
    if (!p) return reject(res, 404, ["unknown_order"]);
    if (p.state !== "quoted") return reject(res, 409, [`order_not_open:${p.state}`]);
    if (!(p.challenge.exp >= Math.floor(Date.now() / 1000))) return reject(res, 410, ["order_expired"]);
    if (p.order.promise?.metered) return reject(res, 409, ["metered_not_negotiable"]);
    const sc = req.body as Partial<SignedCounter> | undefined;
    const c = sc?.counter;
    const round = (p.negotiation?.round ?? 0) + 1;
    const max = cfg.negotiation.maxRounds ?? MAX_ROUNDS;
    const ask = BigInt(p.negotiation?.ask ?? p.order.total);
    const list = BigInt(p.negotiation?.list ?? p.order.total);
    if (!c || c.v !== 1 || c.orderId !== p.order.id || c.orderHash !== p.orderHash || c.session !== p.session || c.round !== round || !/^\d+$/.test(String(c.total)) || typeof sc?.nonce !== "string" || sc.nonce.length < 8)
      return reject(res, 400, ["counter_malformed"]);
    if (round > max) return reject(res, 409, ["negotiation_rounds_exhausted"]);
    const counter = BigInt(c.total);
    // Below the current price; or exactly the merchant's own last ask (that is how an agent takes it).
    if (counter > ask || (counter === ask && !p.negotiation)) return reject(res, 400, ["counter_not_below_ask"]);
    // The counter must be signed by the agent this quote was made for.
    const verdict = await buyerVerdict(p.buyerBadge, undefined);
    if (!(await verifySigned(cfg.verifier, sc!.signature!, "signet-counter", c, [verdict.owner, verdict.agentWallet]))) return reject(res, 403, ["counter_bad_signature"]);
    const answer = merchantAnswer({ list, floorBps: BigInt(cfg.negotiation.floorBps), ask, counter, round, maxRounds: max });
    cfg.ledger.append({ type: "negotiation", actor: cfg.badge, orderId: p.order.id, data: { round, counter: counter.toString(), answer: answer.kind, price: ("price" in answer ? answer.price : answer.ask).toString() }, privateRecord: sc });
    if (answer.kind === "ask") {
      p.negotiation = { round, ask: answer.ask.toString(), list: list.toString() };
      store.save();
      return res.status(409).json({ accepted: false, ask: answer.ask.toString(), round });
    }
    // Agreed (or final): this quote is replaced by a new signed offer at the price, as a discount.
    p.state = "rejected";
    store.save();
    await sendQuote(res, { buyerBadge: p.buyerBadge, buyerNonce: sc!.nonce!, lines: p.order.lines, total: list, ageOver: p.ageOver, metered: false, discount: list - answer.price, negotiation: { round, ask: answer.price.toString(), list: list.toString() } });
  }));

  // ---- Clearing --------------------------------------------------------------------------------
  const clearing = store.clearing;
  /** Metered sessions: hash of each session secret, by order id (persisted with the store). */
  const sessions = store.sessions;
  const setState = (c: { rec: ClearingRecord }, state: ClearingState, ref?: string, extra: Record<string, unknown> = {}, privateRecord?: unknown) => {
    const at = new Date();
    c.rec.state = state;
    c.rec.history.push({ state, at: at.toISOString(), ...(ref ? { ref } : {}) });
    c.rec.provisionalUntil = new Date(at.getTime() + (c.rec.promise?.appealSeconds ?? 0) * 1000).toISOString();
    cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: c.rec.orderId, data: { state, ...(ref ? { ref } : {}), ...extra, provisionalUntil: c.rec.provisionalUntil }, privateRecord });
    // Refunds and rulings are what a track record is for: witness the log as soon as they happen.
    if (state !== "captured") void publishLog();
    store.save();
  };
  async function openClearing(order: Order, orderHash: string, who: { owner: string; buyer: string; payer: string; paid: bigint; asset: string }, hold?: { lockId: string; tx: string; until: string }) {
    const c = { rec: { orderId: order.id, orderHash, state: "captured" as ClearingState, promise: order.promise, provisionalUntil: new Date().toISOString(), history: [], ...(hold ? { hold: { ...hold, held: who.paid.toString() } } : {}) } as ClearingRecord, order, ...who };
    clearing.set(order.id, c);
    setState(c, "captured");
    // The refund bond: lock what the buyer paid, payable to the buyer by the arbiter only, until appeals end.
    if (order.promise?.bonded && cfg.clearing?.bond && cfg.clearing.arbiter) {
      const until = new Date(Date.parse(order.promise.refundUntil) + order.promise.appealSeconds * 1000);
      try {
        const b = await cfg.clearing.bond.create(cfg.payTo, bondSpec({ merchant: cfg.payTo, payer: who.payer, arbiter: cfg.clearing.arbiter, token: who.asset, amount: who.paid, until, orderHash }));
        c.rec.bond = { lockId: b.lockId, tx: b.tx, until: until.toISOString() };
        store.save();
        cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: order.id, data: { event: "bonded", lockId: b.lockId, tx: b.tx, until: until.toISOString() } });
      } catch (e) {
        cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: order.id, data: { event: "bond_failed", error: String((e as Error).message).slice(0, 120) } });
      }
    }
    // Metered: nothing is delivered yet; units are used in the session and the note is signed at close.
    if (order.promise?.metered) {
      c.rec.usage = { sku: order.lines[0].sku, cap: order.lines[0].qty, used: 0, closed: false };
      store.save();
      return;
    }
    // Groceries are handed over at once; the note says what was actually delivered and is signed.
    const note: DeliveryNote = { v: 1, orderId: order.id, orderHash, lines: cfg.clearing?.deliver?.(order) ?? order.lines.map((l) => ({ sku: l.sku, qty: l.qty })), deliveredAt: new Date().toISOString() };
    c.rec.delivery = { note, merchantSignature: await signAs(cfg.prover, "signet-delivery", note) };
    setState(c, "delivered", hashOf(note));
  }
  async function payRefund(c: { rec: ClearingRecord; payer: string; asset: string }, amount: bigint): Promise<string> {
    return cfg.clearing!.refund(c.payer, amount, c.asset, refundMemo(c.rec.orderHash));
  }

  app.get("/orders/:id/clearing", (req: Request, res: Response) => {
    const c = clearing.get(req.params.id);
    if (!c) return res.status(404).json({ error: "unknown_order" });
    res.json({ ...c.rec, finality: finality(c.rec) });
  });

  // An owner-approved complaint. Refunded at once when the merchant's own signed note shows the shortfall
  // claimed; otherwise contested and left to the arbiter.
  app.post("/orders/:id/complaint", guarded(async (req: Request, res: Response) => {
    const c = clearing.get(req.params.id);
    if (!c || !cfg.clearing) return reject(res, 404, ["unknown_order"]);
    const complaint = req.body?.complaint as Complaint | undefined;
    const approval = req.body?.approval as ConsentResult | undefined;
    const issues: string[] = [];
    if (c.rec.state !== "delivered") issues.push(`complaint_not_open:${c.rec.state}`);
    // Pay on delivery: a shortfall is settled by capturing less, not by a refund.
    if (c.rec.hold && c.rec.hold.captured === undefined) issues.push("capture_instead_of_complaint");
    if (!complaint || complaint.v !== 1 || complaint.orderId !== c.rec.orderId || complaint.orderHash !== c.rec.orderHash || complaint.asset !== c.asset || !Array.isArray(complaint.failed) || complaint.failed.length === 0 || !/^\d+$/.test(String(complaint.refund)))
      return reject(res, 400, ["complaint_malformed"]);
    if (BigInt(complaint.refund) > c.paid) issues.push("refund_exceeds_payment");
    if (c.rec.promise && Date.now() > Date.parse(c.rec.promise.refundUntil)) issues.push("refund_window_closed");
    const ok = await checkApproval(approval, { owner: c.owner, agent: c.buyer, orderHash: complaintHash(complaint), merchant: cfg.badge, amount: complaint.refund, asset: complaint.asset }, cfg.verifier, cfg.proofs?.checker);
    issues.push(...ok.issues.map((i) => `complaint_${i}`));
    if (issues.length) return reject(res, 403, issues, c.rec.orderId, c.buyer);
    c.rec.complaint = complaint;
    setState(c, "disputed", complaintHash(complaint), {}, { complaint, approval });
    const own = deliveryShortfall(c.order, c.rec.delivery!.note);
    const claimed = BigInt(complaint.refund);
    if (claimed <= own.refund && complaint.failed.every((f) => own.failed.includes(f))) {
      // If the merchant cannot pay (no free balance: say, all of it is in bonds), the complaint stays open
      // for the arbiter, who can pay the buyer from the bond. Never a half-handled complaint.
      const refundTx = await payRefund(c, claimed).catch((e: Error) => {
        cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: c.rec.orderId, data: { event: "self_refund_failed", error: String(e?.message).slice(0, 120) } });
        return undefined;
      });
      if (!refundTx) return res.json({ ...c.rec, finality: finality(c.rec) });
      const resolution: Resolution = { v: 1, orderId: c.rec.orderId, orderHash: c.rec.orderHash, complaintHash: complaintHash(complaint), outcome: "refunded", refund: claimed.toString(), refundTx, by: "merchant", reason: `merchant's own delivery note confirms: ${own.failed.join(", ")}`, decidedAt: new Date().toISOString() };
      c.rec.resolution = { resolution, signature: await signAs(cfg.prover, "signet-resolution", resolution) };
      setState(c, "refunded", refundTx, { refund: claimed.toString(), by: "merchant" });
    }
    res.json({ ...c.rec, finality: finality(c.rec) });
  }));

  // Pay on delivery: the agent reports its capture from the lock. The merchant reads the lock itself (it can
  // only have paid this merchant: the one recipient), checks it covers what its own signed note says was
  // delivered, then releases the rest back to the agent at once. A short capture is left to the arbiter,
  // who can pay the merchant from the lock until it expires.
  app.post("/orders/:id/capture", guarded(async (req: Request, res: Response) => {
    const c = clearing.get(req.params.id);
    if (!c) return reject(res, 404, ["unknown_order"]);
    const h = c.rec.hold;
    if (!h || !cfg.clearing?.holds) return reject(res, 409, ["not_pay_on_delivery"]);
    if (h.captured !== undefined) return res.json({ ...c.rec, finality: finality(c.rec) });
    if (c.rec.state !== "delivered" || !c.rec.delivery) return reject(res, 409, [`not_delivered:${c.rec.state}`]);
    const captureTx = req.body?.captureTx;
    if (captureTx !== undefined && (typeof captureTx !== "string" || !/^(0x)?[0-9a-f]{64}$/i.test(captureTx))) return reject(res, 400, ["capture_malformed"]);
    const lock = await cfg.clearing.holds.info(h.lockId).catch(() => undefined);
    if (!lock) return reject(res, 502, ["hold_unverifiable"]);
    // A Concordium lock pays out by sends, so what left it was captured; the EVM escrow says so itself.
    const captured = cfg.clearing.holds.captured ? await cfg.clearing.holds.captured(h.lockId).catch(() => undefined) : BigInt(h.held) - lock.amount;
    if (captured === undefined) return reject(res, 502, ["hold_unverifiable"]);
    const owed = BigInt(c.order.total) - deliveryShortfall(c.order, c.rec.delivery.note).refund;
    if (captured < owed) {
      cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: c.rec.orderId, data: { event: "capture_short", captured: captured.toString(), owed: owed.toString(), lockId: h.lockId } });
      return reject(res, 409, [`capture_short:${captured}/${owed}`]);
    }
    h.captured = captured.toString();
    h.captureTx = captureTx;
    if (lock.amount > 0n) h.releaseTx = await cfg.clearing.holds.release(h.lockId, cfg.payTo, lock.amount).catch(() => undefined);
    cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: c.rec.orderId, data: { event: "captured", captured: h.captured, captureTx, released: lock.amount.toString(), releaseTx: h.releaseTx, lockId: h.lockId } });
    store.save();
    void publishLog();
    res.json({ ...c.rec, finality: finality(c.rec) });
  }));

  // Metered sessions: each call uses one unit of the cap and returns content signed for that call; close
  // signs the usage note (what was delivered), after which the agent captures only that from its hold.
  const session = (req: Request) => {
    const c = clearing.get(req.params.id);
    const secret = req.header(H.session);
    if (!c?.rec.usage || !secret || sessions.get(c.rec.orderId) !== hashOf(secret)) return undefined;
    return c;
  };
  app.post("/orders/:id/use", guarded(async (req: Request, res: Response) => {
    const c = session(req);
    if (!c) return reject(res, 403, ["no_session"]);
    const u = c.rec.usage!;
    if (u.closed) return reject(res, 409, ["session_closed"]);
    if (u.used >= u.cap) return reject(res, 409, [`session_cap_reached:${u.cap}`]);
    if (!cfg.digital) return reject(res, 501, ["nothing_to_deliver"]);
    const n = u.used + 1;
    const content = await cfg.digital(c.order, n);
    u.used = n;
    store.save();
    const delivery: DigitalDelivery = { v: 1, orderId: c.rec.orderId, orderHash: c.rec.orderHash, n, content, signature: await signAs(cfg.prover, "signet-content", { orderId: c.rec.orderId, orderHash: c.rec.orderHash, n, contentHash: hashOf(content) }) };
    cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: c.rec.orderId, data: { event: "used", n, contentHash: hashOf(content) } });
    res.json(delivery);
  }));
  app.post("/orders/:id/close", guarded(async (req: Request, res: Response) => {
    const c = session(req);
    if (!c) return reject(res, 403, ["no_session"]);
    const u = c.rec.usage!;
    if (!u.closed) {
      u.closed = true;
      const note: DeliveryNote = { v: 1, orderId: c.rec.orderId, orderHash: c.rec.orderHash, lines: [{ sku: u.sku, qty: u.used }], deliveredAt: new Date().toISOString() };
      c.rec.delivery = { note, merchantSignature: await signAs(cfg.prover, "signet-delivery", note) };
      setState(c, "delivered", hashOf(note));
    }
    res.json({ ...c.rec, finality: finality(c.rec) });
  }));

  // The arbiter's signed ruling on a contested complaint.
  app.post("/orders/:id/ruling", guarded(async (req: Request, res: Response) => {
    const c = clearing.get(req.params.id);
    if (!c || !cfg.clearing?.arbiter) return reject(res, 404, ["unknown_order"]);
    const sr = req.body as SignedResolution | undefined;
    const r = sr?.resolution;
    if (c.rec.state !== "disputed" || !c.rec.complaint) return reject(res, 409, [`not_disputed:${c.rec.state}`]);
    if (!r || r.by !== "arbiter" || r.orderId !== c.rec.orderId || r.complaintHash !== complaintHash(c.rec.complaint) || !["refunded", "rejected"].includes(r.outcome) || !/^\d+$/.test(String(r.refund)) || BigInt(r.refund) > c.paid)
      return reject(res, 400, ["ruling_malformed"]);
    if (!(await verifySigned(cfg.verifier, sr!.signature, "signet-resolution", r, [cfg.clearing.arbiter]))) return reject(res, 403, ["ruling_not_by_arbiter"]);
    if (r.outcome === "refunded" && c.rec.bond) {
      // Bonded: the arbiter has already paid the buyer from the bond; the merchant only records it.
      if (typeof r.refundTx !== "string") return reject(res, 400, ["ruling_needs_bond_refund_tx"]);
      c.rec.resolution = { resolution: r, signature: sr!.signature };
      setState(c, "refunded", r.refundTx, { refund: String(r.refund), by: "arbiter", from: "bond" });
    } else if (r.outcome === "refunded") {
      const refundTx = await payRefund(c, BigInt(r.refund));
      c.rec.resolution = { resolution: r, signature: sr!.signature };
      setState(c, "refunded", refundTx, { refund: String(r.refund), by: "arbiter" });
    } else {
      c.rec.resolution = { resolution: r, signature: sr!.signature };
      setState(c, "rejected", hashOf(r), { by: "arbiter" });
    }
    res.json({ ...c.rec, finality: finality(c.rec) });
  }));

  // Request-signature nonces, kept until their signature expires (replays inside the window are refused).
  const sigNonces = new Map<string, number>();
  const seenNonce = (nonce: string, expires: number) => {
    const now = Math.floor(Date.now() / 1000);
    for (const [n, e] of sigNonces) if (e < now) sigNonces.delete(n);
    if (sigNonces.has(nonce)) return true;
    sigNonces.set(nonce, expires);
    return false;
  };

  /**
   * A settled payment: sign the receipt, record it, open clearing. Used by /pay, and by /reconcile when the
   * chain confirms a payment whose settlement outcome was unknown.
   */
  const completePaid = async (p: Pending, s: SettleResponse, who: NonNullable<Pending["verified"]>, holdInfo?: { lockId: string; until: string }) => {
    const orderId = p.order.id;
    const receipt: Receipt = await signReceipt(
      {
        v: 1,
        orderId,
        orderHash: p.orderHash,
        paid: p.requirements.amount,
        asset: p.requirements.asset,
        network: s.network ?? cfg.rail.network,
        txHash: s.transaction,
        explorer: cfg.rail.explorerTx?.(s.transaction),
        buyer: who.buyer,
        payer: who.payer,
        merchant: cfg.badge,
        payTo: p.requirements.payTo,
        mandateHash: who.mandateHash,
        settledAt: new Date().toISOString(),
        ...(holdInfo ? { hold: holdInfo } : {}),
      },
      cfg.prover,
    );
    p.state = "paid";
    p.paid = receipt;
    delete p.unsettledTx;
    store.addReceived(who.buyer, receipt.asset, BigInt(receipt.paid));
    store.save();
    cfg.ledger.append({ type: "payment_settled", actor: cfg.badge, orderId, data: { amount: receipt.paid, asset: receipt.asset, txHash: s.transaction, buyer: who.buyer, direction: "in", ...(holdInfo ? { held: true, lockId: holdInfo.lockId } : {}) } });
    let digital: DigitalDelivery | undefined;
    if (cfg.digital && !p.order.promise?.metered) {
      const content = await cfg.digital(p.order);
      digital = { v: 1, orderId, orderHash: p.orderHash, content, signature: await signAs(cfg.prover, "signet-content", { orderId, orderHash: p.orderHash, contentHash: hashOf(content) }) };
    }
    cfg.ledger.append({ type: "delivery", actor: cfg.badge, orderId, data: { receiptHash: hashOf(receipt), ...(digital ? { contentHash: hashOf(digital.content) } : {}) }, privateRecord: receipt });
    if (cfg.clearing && who.mandateOwner) await openClearing(p.order, p.orderHash, { owner: who.mandateOwner, buyer: who.buyer, payer: receipt.payer, paid: BigInt(receipt.paid), asset: receipt.asset }, holdInfo && { ...holdInfo, tx: s.transaction });
    void publishLog();
    return { receipt, digital };
  };

  /**
   * A payment whose settlement outcome was unknown, completed once the chain decides: the named transaction
   * must be finalized and carry exactly this order's transfer (payer, payee, token, amount, order memo).
   * Then the receipt is issued as on /pay. Each order completes once. Anyone may ask: the chain decides.
   */
  app.post("/orders/:id/reconcile", guarded(async (req: Request, res: Response) => {
    const p = pending.get(req.params.id);
    if (!p) return res.status(404).json({ error: "unknown_order" });
    if (p.state === "paid" && p.paid) return res.json(p.paid);
    const txHash = req.body?.txHash;
    if (typeof txHash !== "string" || !/^(0x)?[0-9a-f]{64}$/i.test(txHash)) return res.status(400).json({ error: "signet_rejected", reasons: ["tx_malformed"] });
    if (p.state === "quoted") return res.status(409).json({ error: "signet_rejected", reasons: ["order_not_paid_for"] });
    if (p.unsettledTx && p.unsettledTx !== txHash) return res.status(409).json({ error: "signet_rejected", reasons: ["not_the_submitted_transaction"] });
    if (p.order.promise?.payOnDelivery) return res.status(409).json({ error: "signet_rejected", reasons: ["reconcile_hold_unsupported"] });
    if (!cfg.chain) return res.status(501).json({ error: "signet_rejected", reasons: ["reconcile_unavailable"] });
    // Who verification found paying: kept on the order since this change; from the ledger for older orders.
    const verifiedEntry = [...cfg.ledger.all].reverse().find((e) => e.type === "payment_verified" && e.orderId === p.order.id);
    const who = p.verified ?? (verifiedEntry && typeof verifiedEntry.data.payer === "string" ? { buyer: String(verifiedEntry.data.buyer ?? p.buyerBadge), payer: verifiedEntry.data.payer, mandateHash: verifiedEntry.data.mandate as string | undefined, mandateOwner: (await cfg.registry.check(p.buyerBadge).catch(() => undefined))?.owner } : undefined);
    if (!who) return res.status(409).json({ error: "signet_rejected", reasons: ["payment_never_verified"] });
    const transfers = await cfg.chain.transfers(txHash).catch(() => undefined);
    if (!transfers) return res.status(409).json({ error: "signet_rejected", reasons: ["payment_not_final"] });
    const memo = orderMemo(p.orderHash);
    if (!transfers.some((t) => t.from === who.payer && t.to === p.requirements.payTo && t.asset === p.requirements.asset && t.amount === p.requirements.amount && t.memo === memo)) return res.status(409).json({ error: "signet_rejected", reasons: ["payment_does_not_match_order"] });
    p.verified = who;
    const { receipt } = await completePaid(p, { success: true, transaction: txHash, network: cfg.rail.network, payer: who.payer } as SettleResponse, who);
    cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId: p.order.id, data: { event: "settlement_reconciled", txHash } });
    res.json(receipt);
  }));

  app.post("/orders/:id/pay", guarded(async (req: Request, res: Response) => {
    const p = pending.get(req.params.id);
    if (!p) return reject(res, 404, ["unknown_order"]);
    const orderId = p.order.id;
    if (p.state !== "quoted") return reject(res, 409, [p.state === "paid" ? "order_already_paid" : "order_already_used"], orderId);
    // Claim the order before the first await (and on disk): a concurrent or post-restart request sees in_flight.
    p.state = "in_flight";
    store.save();
    const refuse = (status: number, reasons: string[], actor?: string) => {
      p.state = "rejected";
      store.save();
      return reject(res, status, reasons, orderId, actor);
    };
    if (!(p.challenge.exp >= Math.floor(Date.now() / 1000))) return refuse(410, ["order_expired"]);

    const proof = decodeHeader<BadgeProof>(req.header(H.proof));
    const attest = decodeHeader<AttributeProof[]>(req.header(H.attest)) ?? [];
    const consent = decodeHeader<ConsentResult>(req.header(H.consent));
    const sigHeader = req.header(H.paymentSignature);
    if (!proof || !sigHeader) return refuse(400, ["missing_proof_or_payment"]);
    let payment: PaymentPayload;
    try {
      payment = decodePaymentSignatureHeader(sigHeader);
    } catch {
      return refuse(400, ["bad_payment_header"]);
    }
    const paymentId = hashOf(payment.payload);
    if (store.hasSeenPayment(paymentId)) return refuse(409, ["payment_replayed"], proof.badge);
    store.markPaymentSeen(paymentId);

    /**
     * The payment must be the payer's very next transaction after everything its spend proof counts.
     * Otherwise two payments signed on the same proof (to two merchants at once) could both pass the same
     * budget check: with this, they share one nonce and the chain finalizes only one; a payment signed
     * further ahead needs a proof listing a transaction that is not on chain yet (incomplete). Fail closed.
     */
    const nonceIssues = (spendProof: unknown, from: { nonce: string }): string[] => {
      const n = cfg.rail.payerNonce?.(payment);
      if (n === undefined) return ["payment_nonce_unverifiable"];
      const txs = (spendProof as { txs?: unknown[] } | undefined)?.txs;
      if (!Array.isArray(txs)) return [];
      return n === BigInt(from.nonce) + BigInt(txs.length) ? [] : ["payment_nonce_not_next"];
    };

    // Paid on an EVM chain (Base) instead of Concordium: the payer must be the external agent's own key.
    const evm = cfg.rail.network.startsWith("eip155:");
    let evmPayer: string | undefined;

    // Who is paying, and can they prove it?
    const mandateHeader = decodeHeader<MandateHeader>(req.header(H.mandate));
    const verdict = await buyerVerdict(proof.badge, mandateHeader?.external?.key);
    const issues: string[] = [];
    if (proof.badge !== p.buyerBadge) issues.push("badge_changed_since_quote");
    if (!verdict.verified) issues.push("buyer_not_verified", ...verdict.issues);
    issues.push(...(await checkBadgeProof(proof, { audience: cfg.badge, orderHash: p.orderHash, nonce: p.challenge.nonce, session: p.session }, [verdict.owner, verdict.agentWallet], cfg.verifier)));

    // The owner's mandate, checked here as well: a compromised buyer runtime that skips its own
    // mandate check still cannot get paid outside the owner's limits.
    let externalKeyChecked: string | undefined;
    let mandateCheck: { hash?: string; evaluation?: MandateEvaluation } = {};
    let mandateOwner: string | undefined;
    let approvalAuditTx: string | undefined;
    let ap2Reference: string | undefined;
    const requestHeaders = () => {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
      return { method: req.method, authority: String(req.headers.host ?? ""), path: new URL(req.originalUrl, "http://local").pathname, headers };
    };
    if (!mandateHeader) issues.push("mandate_missing");
    else if (mandateHeader.delegation) {
      // A sub-agent paying under the owner's mandate (core/delegation.ts): the root mandate as usual, then
      // every link of the chain, the owner's Stop, and one budget counted from chain across all accounts.
      const root = mandateHeader.mandate?.mandate;
      const rootVerdict = root ? await cfg.registry.check(root.agent) : undefined;
      const m = await checkSignedMandate(mandateHeader.mandate, { agent: root?.agent ?? "", owner: rootVerdict?.owner, publishedHash: rootVerdict?.mandateHash }, cfg.verifier);
      mandateOwner = m.mandate?.owner;
      issues.push(...m.issues);
      if (root?.external || mandateHeader.external || isExternalAgentId(proof.badge)) issues.push("external_delegation_unsupported");
      if (m.mandate && m.issues.length === 0) {
        const chain = await checkDelegationChain(m.mandate, mandateHeader.delegation.chain, { payer: p.buyerBadge, badges: (b) => cfg.registry.check(b), verifier: cfg.verifier });
        issues.push(...chain.issues);
        // The owner's Stop is the root credential: revoking it cuts off every sub-agent below.
        if (m.mandate.credential || cfg.credentials?.require) issues.push(...(await checkMandateCredential(m.mandate, cfg.credentials?.reader, { require: cfg.credentials?.require, modules: cfg.credentials?.modules })));
        if (chain.issues.length === 0) {
          const leafKey = mandateHeader.delegation.chain.at(-1)!.delegation.holderKey;
          issues.push(...checkHolderProof(mandateHeader.holder, leafKey, { audience: cfg.badge, orderHash: p.orderHash, session: p.session, nonce: p.challenge.nonce }));
          issues.push(...verifyRequest(requestHeaders(), { pubHex: leafKey, require: ["payment-signature"], nonceSeen: (n, exp) => seenNonce(n, exp) }));
          const proofs = [...(mandateHeader.delegation.spendProofs ?? []), mandateHeader.spendProof];
          if (!cfg.spend) issues.push("spend_proof_unverifiable");
          else if (proofs.length !== chain.accounts.length) issues.push("spend_proof_missing");
          else {
            const internal = chain.accounts.map((a) => a.account);
            // Reservation (core/delegation.ts, formal/Signet.tla): every link on the payer's path must be anchored
            // by its delegating account and still fit that account's budget where it was anchored; then only the
            // payer's own spending (plus its own reservations) counts against its own slice.
            let payer: { spentToday: bigint; paymentsLastHour?: number; recent?: { amount: bigint; time: number }[] } = { spentToday: 0n };
            const links = mandateHeader!.delegation!.chain;
            for (const [i, a] of chain.accounts.entries()) {
              const r = await checkSpendProof(proofs[i], { account: a.account, from: a.spendFrom!, asset: m.mandate.asset, internal }, cfg.spend);
              issues.push(...r.issues.map((x) => `${x}:${a.badge}`));
              if (r.issues.length) continue;
              const res = reservations(r.anchors ?? [], BigInt(chain.levels[i].dailyLimit));
              if (i < links.length) {
                const link = links[i].delegation;
                const anchored = res.valid.get(delegationHash(link));
                if (!anchored || anchored.daily !== link.dailyLimit || anchored.until !== link.validUntil) issues.push(`delegation_not_reserved:${i}`);
              }
              if (a.account === proof.account) {
                issues.push(...nonceIssues(proofs[i], a.spendFrom!));
                payer = { spentToday: (r.spentToday ?? 0n) + res.reservedToday, paymentsLastHour: r.paymentsLastHour, recent: r.recent };
              }
            }
            if (issues.length === 0) {
              const self = await cfg.registry.check(cfg.badge);
              const evaluation = evaluateChain(chain.levels, {
                merchant: { badge: cfg.badge, verified: self.verified, business: self.ownerKind === "business" },
                asset: p.requirements.asset,
                amount: BigInt(p.requirements.amount),
                categories: p.order.categories,
                description: p.order.lines.map((l) => `${l.qty}x ${l.name}`).join(", "),
              }, payer);
              mandateCheck = { hash: m.hash, evaluation };
              if (evaluation.decision === "deny") issues.push(...evaluation.reasons.map((r) => `mandate:${r}`));
              if (evaluation.decision === "consent") {
                const approval = await checkApprovals(consent, m.mandate, { owner: m.mandate.owner, agent: p.buyerBadge, orderHash: p.orderHash, merchant: cfg.badge, amount: p.requirements.amount, asset: p.requirements.asset }, cfg.verifier, cfg.proofs?.checker);
                issues.push(...approval.issues);
                approvalAuditTx = approval.auditAnchorTx;
              }
            }
          }
        }
      }
    } else {
      const m = await checkSignedMandate(mandateHeader.mandate, { agent: p.buyerBadge, owner: verdict.owner, publishedHash: verdict.mandateHash }, cfg.verifier);
      mandateOwner = m.mandate?.owner;
      issues.push(...m.issues);
      if (m.mandate && m.issues.length === 0 && (m.mandate.external || isExternalAgentId(p.buyerBadge))) {
        // External agent: the EVM key the mandate names must be bound to the mandate's owner in CIS-8 (read
        // from chain now: a revoked binding stops the agent) and must have signed this order.
        const ext = await checkExternalAuthority(m.mandate, mandateHeader.external, { audience: cfg.badge, orderHash: p.orderHash, session: p.session, nonce: p.challenge.nonce }, cfg.external?.reader);
        issues.push(...ext);
        if (ext.length === 0 && m.mandate.external) externalKeyChecked = externalAgentId(keyOf(m.mandate.external));
      }
      if (m.mandate && m.issues.length === 0 && (m.mandate.credential || cfg.credentials?.require)) {
        // Revocation is read from chain on every payment: the owner's Stop works without the agent.
        issues.push(...(await checkMandateCredential(m.mandate, cfg.credentials?.reader, { require: cfg.credentials?.require, modules: cfg.credentials?.modules })));
        if (m.mandate.credential) {
          issues.push(...checkHolderProof(mandateHeader.holder, m.mandate.credential.holderKey, { audience: cfg.badge, orderHash: p.orderHash, session: p.session, nonce: p.challenge.nonce }));
          // RFC 9421 / Web Bot Auth: the request itself, x402 payment included, signed by the same key.
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : v;
          issues.push(
            ...verifyRequest(
              { method: req.method, authority: String(req.headers.host ?? ""), path: new URL(req.originalUrl, "http://local").pathname, headers },
              { pubHex: m.mandate.credential.holderKey, require: ["payment-signature"], nonceSeen: (n, exp) => seenNonce(n, exp) },
            ),
          );
        }
      }
      if (m.mandate && m.issues.length === 0) {
        // With spendFrom, today's spend is computed from chain (nonce-complete proof); the agent's own
        // statement is still checked but cannot lower it. Without it, the signed statement is used.
        const statement = await checkSpend(
          mandateHeader.spend,
          { agent: p.buyerBadge, asset: m.mandate.asset, orderHash: p.orderHash, account: proof.account, atLeast: store.received(p.buyerBadge, m.mandate.asset) },
          cfg.verifier,
        );
        let spend: { issues: string[]; spent?: bigint; paymentsLastHour?: number; recent?: { amount: bigint; time: number }[]; total?: bigint } = statement;
        if (evm) {
          // Paid on an EVM chain (Base): only external agents, from their own key; spending read from the
          // chain's public Transfer logs for that address (complete: logs cannot be hidden). Fail closed.
          // A smart wallet pays only if the agent's bound key is one of its owners, read live from chain.
          const key = m.mandate.external;
          evmPayer = key ? (key.wallet ?? externalAddress(keyOf(key))) : undefined;
          const walletIssue = key?.wallet
            ? await (async () => {
                const owners = cfg.evmWallets ? await cfg.evmWallets.owners(key.wallet!).catch(() => undefined) : undefined;
                if (!owners) return "evm_wallet_unverifiable";
                return owners.some((o) => sameAddress(o, externalAddress(keyOf(key)))) ? undefined : "evm_wallet_not_agent_key";
              })()
            : undefined;
          const base = evmPayer && cfg.evmSpend ? await evmSpend(cfg.evmSpend, evmPayer, m.mandate.asset) : undefined;
          if (!key) spend = { ...spend, issues: [...spend.issues, "evm_payment_needs_external_agent"] };
          else if (walletIssue) spend = { ...spend, issues: [...spend.issues, walletIssue] };
          else if (!base) spend = { ...spend, issues: [...spend.issues, "evm_spend_unverifiable"] };
          else spend = { issues: statement.issues, spent: statement.spent !== undefined && statement.spent > base.spentToday ? statement.spent : base.spentToday, paymentsLastHour: base.paymentsLastHour, recent: base.recent };
        } else if (m.mandate.spendFrom) {
          const chain = cfg.spend
            ? await checkSpendProof(mandateHeader.spendProof, { account: proof.account, from: m.mandate.spendFrom, asset: m.mandate.asset }, cfg.spend)
            : { issues: ["spend_proof_unverifiable"] };
          // The agent's own delegations reserve their slices out of its budget (core/delegation.ts).
          const reserved = reservations(chain.anchors ?? [], BigInt(m.mandate.dailyLimit)).reservedToday;
          const fromChain = chain.spentToday !== undefined ? chain.spentToday + reserved : undefined;
          const spent = fromChain !== undefined && statement.spent !== undefined ? (fromChain > statement.spent ? fromChain : statement.spent) : undefined;
          spend = { issues: [...statement.issues, ...chain.issues, ...nonceIssues(mandateHeader.spendProof, m.mandate.spendFrom)], spent, paymentsLastHour: chain.paymentsLastHour, recent: chain.recent, total: chain.spentTotal };
        } else if (m.mandate.maxDelegationDepth) {
          // Delegations are only discoverable through a nonce-complete spend proof: without one, no budget.
          spend = { ...spend, issues: [...spend.issues, "delegation_needs_spend_proof"] };
        }
        issues.push(...spend.issues);
        if (spend.spent !== undefined && spend.issues.length === 0) {
          const self = await cfg.registry.check(cfg.badge);
          const evaluation = evaluateMandate(
            m.mandate,
            {
              merchant: { badge: cfg.badge, verified: self.verified, business: self.ownerKind === "business" },
              asset: p.requirements.asset,
              amount: BigInt(p.requirements.amount),
              categories: p.order.categories,
              description: p.order.lines.map((l) => `${l.qty}x ${l.name}`).join(", "),
            },
            spend.spent,
            new Date(),
            // Velocity: counted from chain (spend proof); without one it is unverifiable, so the owner is asked.
            // Total limit: everything the agent's account paid out since the mandate started, counted from chain.
            { paymentsLastHour: spend.paymentsLastHour, recent: spend.recent, spentTotal: spend.total },
          );
          mandateCheck = { hash: m.hash, evaluation };
          if (evaluation.decision === "deny") issues.push(...evaluation.reasons.map((r) => `mandate:${r}`));
          // AP2 interop: a payment within the limits may carry (or, with ap2.require, must carry) an AP2 closed
          // payment mandate, checked by AP2's own rules against the registry's issuer key read from chain and
          // with the budget from Signet's spend count. Over-limit payments carry the owner's approval instead.
          const ap2Header = req.header(H.ap2);
          if (cfg.ap2 && evaluation.decision === "allow" && (ap2Header || cfg.ap2.require)) {
            const reg = m.mandate.credential?.registry;
            const key = reg && cfg.credentials?.reader?.issuerKey ? await cfg.credentials.reader.issuerKey(reg).catch(() => undefined) : undefined;
            if (!ap2Header) issues.push("ap2_mandate_missing");
            else if (!key) issues.push("ap2_unverifiable");
            else {
              const { currency, minorDigits } = ap2Currency(p.requirements.asset);
              const v = verifyAp2Payment(ap2Header, { issuerKeyHex: key, aud: cfg.badge, nonce: p.challenge.nonce, transactionId: p.orderHash, spentMinor: toMinor(spend.spent, 6, minorDigits) });
              if (!v.ok) issues.push(...v.errors.map((e) => `ap2:${e}`));
              else {
                if (v.payee?.id !== cfg.badge) issues.push("ap2:payee_mismatch");
                if (v.amount?.currency !== currency || v.amount?.amount !== toMinor(BigInt(p.requirements.amount), 6, minorDigits)) issues.push("ap2:amount_mismatch");
                ap2Reference = v.reference;
              }
            }
          }
          if (evaluation.decision === "consent") {
            const approval = await checkApprovals(
              consent,
              m.mandate,
              { owner: m.mandate.owner, agent: p.buyerBadge, orderHash: p.orderHash, merchant: cfg.badge, amount: p.requirements.amount, asset: p.requirements.asset },
              cfg.verifier,
              cfg.proofs?.checker,
            );
            issues.push(...approval.issues);
            approvalAuditTx = approval.auditAnchorTx;
          }
        }
      }
    }

    // Age-restricted goods: zero-knowledge proof about the accountable owner (mandate owner) or the
    // agent's own account (Agent IDP), bound to this order. Verify & Pay: checked with the payment.
    let ageCheck: { subject?: string; auditAnchorTx?: string } | undefined;
    if (p.ageOver) {
      const a = attest.find((x) => x.kind === "age_over" && x.threshold >= p.ageOver!);
      let ok = false;
      if (a && p.ageRequest && cfg.proofs) {
        const r = await checkAgePresentation(p.ageRequest, a.proof, { threshold: p.ageOver, orderHash: p.orderHash, accounts: [verdict.owner, mandateOwner, proof.account] }, cfg.proofs.checker);
        ok = r.ok;
        ageCheck = { subject: r.subject, auditAnchorTx: r.auditAnchorTx };
        if (!r.ok) issues.push(...r.issues);
      } else if (a && !p.ageRequest && cfg.attributes) ok = await cfg.attributes.verify(proof.account, a, p.challenge.nonce);
      if (!ok) issues.push(`age_over_${p.ageOver}_not_proven`);
    }

    // The payer on the payment must be the account that proved the badge.
    const v = await cfg.rail.verify(payment, p.requirements);
    if (!v.isValid) issues.push(`payment_invalid:${v.invalidReason}`);
    else if (evm ? !sameAddress(v.payer, evmPayer) : v.payer !== proof.account) issues.push(evm ? "payer_not_agent_key" : "payer_not_badge_account");

    if (issues.length) return refuse(403, issues, proof.badge);
    cfg.ledger.append({
      type: "payment_verified",
      actor: cfg.badge,
      orderId,
      data: {
        buyer: proof.badge,
        payer: v.payer,
        ageOver: p.ageOver,
        mandate: mandateCheck.hash,
        mandateDecision: mandateCheck.evaluation?.decision,
        mandateReasons: mandateCheck.evaluation?.reasons,
        ...(externalKeyChecked ? { externalKey: externalKeyChecked } : {}),
        spentBefore: mandateCheck.evaluation?.spentToday,
        ap2: ap2Reference,
        consent: consent ? { method: consent.method, textHash: consent.textHash, requestAnchorTx: consent.requestAnchorTx, auditAnchorTx: approvalAuditTx ?? consent.auditAnchorTx, ...(consent.person && mandateCheck.evaluation?.decision === "consent" ? { verifiedPerson: true, personRequestAnchorTx: consent.personRequestAnchorTx } : {}) } : undefined,
        age: ageCheck,
      },
      // Kept privately for a dispute file: what the agent presented and what the merchant signed.
      privateRecord: { mandate: mandateHeader?.mandate, delegation: mandateHeader?.delegation?.chain, approval: consent, merchantProof: p.merchantProof, session: p.session },
    });

    // Kept before settling, so a payment the chain confirms only later can still be completed (reconcile).
    p.verified = { buyer: proof.badge, payer: v.payer!, mandateHash: mandateCheck.hash, mandateOwner };
    if (mandateHeader?.mandate) p.mandate = mandateHeader.mandate;
    const s = await cfg.rail.settle(payment, p.requirements);
    // Submitted but not decided: never "not paid". The order stays in flight with its transaction (core/settlement.ts).
    if (!s.success && isSettlementUnknown(s.errorReason)) {
      p.unsettledTx = s.transaction;
      store.save();
      cfg.ledger.append({ type: "payment_unknown", actor: cfg.badge, orderId, data: { txHash: s.transaction, buyer: proof.badge, amount: p.requirements.amount, asset: p.requirements.asset } });
      return res.status(502).json({ error: "signet_rejected", reasons: [SETTLEMENT_UNKNOWN], txHash: s.transaction });
    }
    if (!s.success) return refuse(402, [`settlement_failed:${s.errorReason}`], proof.badge);
    // Pay on delivery: the settled transaction funded the agent's lock; the receipt names it.
    const heldIn = p.order.promise?.payOnDelivery ? (s.extensions?.[HOLD_SCHEME] as { lockId?: string } | undefined)?.lockId : undefined;
    if (p.order.promise?.payOnDelivery && !heldIn) return refuse(502, ["hold_lock_unknown"], proof.badge);
    const holdInfo = heldIn ? { lockId: heldIn, until: new Date(holdUntil(p.order.promise!)).toISOString() } : undefined;
    const { receipt, digital } = await completePaid(p, s, p.verified, holdInfo);
    if (cfg.offerKey)
      s.extensions = { ...(s.extensions ?? {}), [OFFER_RECEIPT]: { info: { receipt: signReceiptArtifact({ version: 1, network: s.network, resourceUrl: resourceUrlOf(orderId), payer: receipt.payer, issuedAt: Math.floor(Date.now() / 1000) }, cfg.offerKey.privateKey, cfg.offerKey.publicKey) } } };
    if (digital) res.setHeader(H.content, encodeHeader(digital));
    // Metered and paid access: the session secret goes to the paying agent only (not in the receipt, which is evidence).
    const c0 = clearing.get(orderId);
    const access = !p.order.promise?.metered && p.order.lines.some((l) => cfg.catalog.find((c) => c.sku === l.sku)?.access);
    if ((p.order.promise?.metered && c0?.rec.usage) || access) {
      const secret = randomHex(32);
      sessions.set(orderId, hashOf(secret));
      store.save();
      res.setHeader(H.session, secret);
    }
    res.status(200).setHeader(H.paymentResponse, encodePaymentResponseHeader(s)).json(receipt);
  }));

  /**
   * Receipt with its Merkle inclusion proof. 202 until the log batch holding the receipt's `delivery`
   * entry has been anchored (anchorPending on this ledger).
   */
  app.get("/receipts/:orderId", (req: Request, res: Response) => {
    const p = pending.get(req.params.orderId);
    if (!p?.paid) return res.status(404).json({ error: "unknown_receipt" });
    const proof = buildReceiptProof(cfg.ledger, p.paid);
    if (!proof) return res.status(202).json({ status: "pending_anchor", receipt: p.paid });
    res.json(proof);
  });

  /**
   * The receipt's trust bundle (core/trustcard.ts), addressed by the receipt's hash: the receipt proof, the
   * mandate it names, a witnessed checkpoint covering it with the inclusion proof, and the clearing record.
   * Public by design (it is evidence), so any origin may read it: the verifier runs in the reader's browser.
   */
  app.get("/r/:receiptHash", async (req: Request, res: Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const want = String(req.params.receiptHash).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) return res.status(400).json({ error: "bad_receipt_hash" });
    const p = [...pending.values()].find((x) => x.paid && hashOf(x.paid) === want);
    if (!p?.paid) return res.status(404).json({ error: "unknown_receipt" });
    const proof = buildReceiptProof(cfg.ledger, p.paid);
    if (!proof) return res.status(202).json({ status: "pending_anchor" });
    let log: TrustBundle["log"];
    const l = cfg.log;
    if (l) {
      if (!l.publisher.latest || l.publisher.latest.checkpoint.size <= proof.entry.seq) await publishLog();
      await logChain;
      const latest = l.publisher.latest;
      if (latest && latest.checkpoint.size > proof.entry.seq) {
        const inclusion = tlogInclusion(l.publisher.leaves(latest.checkpoint.size), proof.entry.seq).map((b) => b.toString("base64"));
        log = { vkey: l.publisher.vkey, note: latest.note, inclusion, ...(latest.anchorTx ? { anchorTx: latest.anchorTx } : {}) };
      }
    }
    const c = clearing.get(p.order.id);
    const bundle: TrustBundle = {
      v: 1,
      kind: "signet-trust-bundle",
      proof,
      ...(p.mandate ? { mandate: p.mandate } : {}),
      ...(log ? { log } : {}),
      ...(c ? { clearing: { ...structuredClone(c.rec), finality: finality(c.rec) } } : {}),
    };
    res.json(bundle);
  });

  const view: MerchantView = {
    clearing: () => [...clearing.values()].map((c) => structuredClone({ record: c.rec, order: c.order, buyer: c.buyer, payer: c.payer, paid: c.paid.toString(), asset: c.asset })),
    log: () => {
      const l = cfg.log?.publisher;
      if (!l?.latest) return undefined;
      return { origin: l.origin, size: l.latest.checkpoint.size, witnessed: l.latest.witnessed, anchorTx: l.latest.anchorTx };
    },
  };
  /**
   * Drop-in x402 paywall for any route of an existing Express app: `app.get("/forecast", signet.paywall("forecast"), handler)`.
   * Without a paid order the route answers 402 with an x402 v2-shaped body whose `signet` extension says how to
   * buy (the Signet order flow, where every check runs: mandate, spend proof, Stop, badge, approvals). With
   * X-SIGNET-ORDER and the order's X-SIGNET-SESSION secret, each request uses one unit of that order's quantity
   * of the sku, and the handler runs. Fails closed: unknown order, wrong secret, other sku, used up.
   */
  const paywall = (sku: string) => {
    const item = cfg.catalog.find((c) => c.sku === sku);
    if (!item?.access) throw new Error(`paywall: catalog item ${sku} must be marked access: true`);
    return (req: Request, res: Response, next: () => void) => {
      const orderId = req.header(H.order);
      const secret = req.header(H.session);
      if (!orderId || !secret) {
        return res.status(402).json({
          x402Version: 2,
          error: "payment_required",
          resource: { url: req.originalUrl, description: item.name },
          accepts: [],
          extensions: {
            signet: {
              merchant: cfg.badge,
              discovery: "/.well-known/signet",
              order: { lines: [{ sku, qty: 1 }], asset: cfg.asset, unitPrice: item.unitPrice.toString() },
              flow: ["POST /orders", "POST /orders/:id/pay", `retry with ${H.order} and ${H.session}`],
            },
          },
        });
      }
      const p = pending.get(orderId);
      const qty = p?.paid ? p.order.lines.filter((l) => l.sku === sku).reduce((a, l) => a + l.qty, 0) : 0;
      const issues: string[] = [];
      if (!p?.paid) issues.push("order_not_paid");
      else if (sessions.get(orderId) !== hashOf(secret)) issues.push("access_secret_wrong");
      else if (qty === 0) issues.push("order_not_for_route");
      else if ((store.accessUsed.get(orderId) ?? 0) >= qty) issues.push(`access_used_up:${qty}`);
      if (issues.length) {
        cfg.ledger.append({ type: "payment_rejected", actor: cfg.badge, orderId, data: { reasons: issues, by: cfg.badge, route: req.path } });
        return res.status(403).json({ error: "signet_rejected", reasons: issues });
      }
      const n = (store.accessUsed.get(orderId) ?? 0) + 1;
      store.accessUsed.set(orderId, n);
      store.save();
      cfg.ledger.append({ type: "clearing", actor: cfg.badge, orderId, data: { event: "access_used", sku, n, of: qty, route: req.path } });
      next();
    };
  };
  return Object.assign(app, { view, paywall });
}
