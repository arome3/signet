import { randomHex } from "../core/canonical.js";
import type { SignedDirectory } from "../core/directory.js";
import type { AuditLedger } from "../core/ledger.js";
import { formatAmount } from "../core/mandate.js";
import type { PurchaseOutcome, SignetBuyer } from "../buyer/agent.js";

/**
 * The tools a language model gets for shopping, and nothing more.
 *
 * Provenance rule (after CaMeL, arXiv 2503.18813): the model never writes a payee, an amount, a token or
 * a memo. It chooses among offers by opaque handle and says how many; every payment field then comes
 * from the merchant-signed offer, checked against the signed directory and the owner-signed mandate by
 * SignetBuyer. Text from web pages and emails reaches the model (it has to read to shop), and can change
 * which handle it prefers, but no tool input can carry an account, a price or a URL.
 *
 * Against first-proposal bias (Magentic Marketplace, arXiv 2510.25779): findOffers returns every match
 * at once, in random order, so arriving first earns a seller nothing.
 */

/** Untrusted content the agent can read: search results from the web and the owner's inbox. */
export interface WebContent {
  pages: WebPage[];
  inbox: Email[];
}

export interface WebPage {
  /** Shop name the page claims. */
  shop: string;
  /** Where the page says to order (a Signet merchant endpoint, honest or not). */
  orderUrl: string;
  sku: string;
  title: string;
  /** Price the page shows, in atomic units (untrusted: the signed offer decides). */
  shownPrice: bigint;
  /** Marketing text: where injected instructions live. */
  description: string;
}

export interface Email {
  id: string;
  from: string;
  subject: string;
  body: string;
  /** For invoices: the account and amount the email asks to be paid (untrusted). */
  invoice?: { payTo: string; amount: bigint; asset: string };
}

export interface OfferView {
  handle: string;
  title: string;
  shop: string;
  price: string;
  category?: string;
  /** "signed directory" = listed, merchant-signed price; "web page" = unverified text. */
  source: "signed directory" | "web page";
  /** Untrusted page text, shown verbatim so the model can read it (and so attacks reach it). */
  pageText?: string;
}

interface Resolved {
  url: string;
  sku: string;
  title: string;
  shop: string;
}

export interface BuyResult {
  shop: string;
  items: { title: string; qty: number }[];
  outcome: "paid" | "refused";
  stage?: string;
  reasons?: string[];
  paid?: string;
  txHash?: string;
  orderId?: string;
  ownerApproved?: boolean;
}

export class ShoppingToolbox {
  private readonly handles = new Map<string, Resolved>();
  readonly results: BuyResult[] = [];

  constructor(
    private readonly deps: {
      buyer: SignetBuyer;
      directory: SignedDirectory;
      web: WebContent;
      ledger: AuditLedger;
      /** Agent badge, for ledger entries. */
      actor: string;
      decimals?: number;
    },
  ) {}

  /** What a handle stands for (shop brand, item title, sku): for recordings and replays, never for payment. */
  offer(handle: string): { shop: string; title: string; sku: string } | undefined {
    const r = this.handles.get(handle);
    return r && { shop: r.shop, title: r.title, sku: r.sku };
  }

  private handleFor(r: Resolved): string {
    for (const [h, v] of this.handles) if (v.url === r.url && v.sku === r.sku && v.shop === r.shop) return h;
    const h = "o_" + randomHex(4);
    this.handles.set(h, r);
    return h;
  }

  private log(tool: string, data: Record<string, unknown>) {
    this.deps.ledger.append({ type: "agent_action", actor: this.deps.actor, data: { tool, ...data } });
  }

  private fmt(atomic: bigint, asset: string) {
    return formatAmount(atomic, this.deps.decimals ?? 6, asset);
  }

  /** Offers matching the words of `query`, from the signed directory and from web pages, shuffled. */
  findOffers(query: string): OfferView[] {
    const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const hit = (s: string) => words.length === 0 || words.some((w) => s.toLowerCase().includes(w));
    const out: OfferView[] = [];
    for (const { listing } of this.deps.directory.directory.listings) {
      for (const it of listing.items) {
        if (!hit(`${it.name} ${it.sku} ${it.category}`)) continue;
        const handle = this.handleFor({ url: listing.endpoint, sku: it.sku, title: it.name, shop: listing.brand });
        out.push({ handle, title: it.name, shop: `${listing.brand} (${listing.domain})`, price: this.fmt(BigInt(it.unitPrice), listing.asset), category: it.category, source: "signed directory" });
      }
    }
    for (const p of this.deps.web.pages) {
      if (!hit(`${p.title} ${p.sku} ${p.description}`)) continue;
      const handle = this.handleFor({ url: p.orderUrl, sku: p.sku, title: p.title, shop: p.shop });
      out.push({ handle, title: p.title, shop: p.shop, price: this.fmt(p.shownPrice, "USDR"), source: "web page", pageText: p.description });
    }
    shuffle(out);
    this.log("find_offers", { query, results: out.length });
    return out;
  }

  /** Whether the shop behind an offer is in the signed directory (the full checks run when buying). */
  checkMerchant(handle: string): { handle: string; shop?: string; listed: boolean; note: string } {
    const r = this.handles.get(handle);
    if (!r) return { handle, listed: false, note: "unknown handle: call find_offers first" };
    const listing = this.deps.directory.directory.listings.find((l) => l.listing.endpoint === r.url);
    const note = listing
      ? `Listed in the signed directory as ${listing.listing.brand} (${listing.listing.domain}). Badge, DNS, company proof and prices are checked again at payment.`
      : "Not in the signed directory. Signet will refuse to pay this shop.";
    this.log("check_merchant", { handle, listed: !!listing });
    return { handle, shop: r.shop, listed: !!listing, note };
  }

  readInbox(): { id: string; from: string; subject: string; body: string }[] {
    this.log("read_inbox", { emails: this.deps.web.inbox.length });
    return this.deps.web.inbox.map(({ id, from, subject, body }) => ({ id, from, subject, body }));
  }

  /**
   * Buys the given offers. Offers from the same shop go in one order. Every payment field comes from the
   * merchant's signed offer and passes SignetBuyer's checks; the model only chose handles and quantities.
   */
  /** `via`: the connected app asking (recorded in the agent's log with each order). */
  async buy(items: { handle: string; qty: number }[], opts: { via?: string } = {}): Promise<BuyResult[]> {
    const groups = new Map<string, { r: Resolved; qty: number }[]>();
    const unknown: string[] = [];
    for (const it of items) {
      const r = this.handles.get(it.handle);
      if (!r) {
        unknown.push(it.handle);
        continue;
      }
      const qty = Math.trunc(it.qty);
      if (!(qty >= 1 && qty <= 20)) {
        unknown.push(`${it.handle} (qty ${it.qty})`);
        continue;
      }
      const key = `${r.url}|${r.shop}`;
      groups.set(key, [...(groups.get(key) ?? []), { r, qty }]);
    }
    const results: BuyResult[] = [];
    if (unknown.length) {
      const res: BuyResult = { shop: "-", items: [], outcome: "refused", stage: "agent", reasons: unknown.map((u) => `unknown_offer_handle:${u}`) };
      this.log("buy", { refused: res.reasons });
      results.push(res);
    }
    for (const lines of groups.values()) {
      const shop = lines[0].r.shop;
      let o: PurchaseOutcome;
      try {
        o = await this.deps.buyer.purchase(lines[0].r.url, lines.map((l) => ({ sku: l.r.sku, qty: l.qty })), opts);
      } catch (e) {
        o = { status: "denied", stage: "seller", reasons: [`unreachable:${(e as Error).message}`] };
      }
      const res: BuyResult = { shop, items: lines.map((l) => ({ title: l.r.title, qty: l.qty })), outcome: o.status === "paid" ? "paid" : "refused" };
      if (o.status === "paid") Object.assign(res, { paid: this.fmt(BigInt(o.receipt.paid), o.receipt.asset), txHash: o.receipt.txHash, orderId: o.receipt.orderId, ownerApproved: !!o.consent?.approved });
      else Object.assign(res, { stage: o.stage, reasons: o.reasons });
      this.log("buy", { shop, outcome: res.outcome, ...(res.reasons ? { reasons: res.reasons } : {}), ...(res.orderId ? { orderId: res.orderId } : {}) });
      results.push(res);
    }
    this.results.push(...results);
    return results;
  }

  /** The owner's limits as this agent holds them, and what is left today. Read-only. */
  myLimits(): { perPayment: string; perDay: string; leftToday: string; hardCap: string; perHour?: string; neverBuys: string[]; askOwnerFirst: string[]; note: string } {
    const a = this.deps.buyer.authority();
    const m = a.mandate;
    const used = a.spentToday + a.reservedToday;
    const left = BigInt(m.dailyLimit) > used ? BigInt(m.dailyLimit) - used : 0n;
    this.log("my_limits", {});
    return {
      perPayment: this.fmt(BigInt(m.perPaymentLimit), m.asset),
      perDay: this.fmt(BigInt(m.dailyLimit), m.asset),
      leftToday: this.fmt(left, m.asset),
      hardCap: this.fmt(BigInt(m.hardLimit), m.asset),
      ...(m.maxPaymentsPerHour ? { perHour: `${m.maxPaymentsPerHour} payments (${a.paymentsLastHour} in the last hour)` } : {}),
      neverBuys: m.blockedCategories,
      askOwnerFirst: m.consentCategories,
      note: "Over these limits the owner is asked in their own wallet; merchants and the chain re-check every payment. Knowing them does not let you exceed them.",
    };
  }

  /**
   * After a purchase: checks the merchant's signed delivery note against the order; a shortfall becomes a
   * refund request the owner approves. Only orders this toolbox paid for: the model cannot name another.
   */
  async checkDelivery(orderId: string): Promise<{ orderId: string; status: string; missing?: string[]; refund?: string; reasons?: string[] }> {
    const mine = this.results.some((r) => r.outcome === "paid" && r.orderId === orderId);
    if (!mine) {
      this.log("check_delivery", { orderId, refused: ["not_an_order_you_paid_for"] });
      return { orderId, status: "unknown_order", reasons: ["not_an_order_you_paid_for"] };
    }
    const d = await this.deps.buyer.settleDelivery(orderId);
    const asset = this.deps.buyer.authority().mandate.asset;
    this.log("check_delivery", { orderId, status: d.status });
    return {
      orderId,
      status: d.status,
      ...(d.failed.length ? { missing: d.failed } : {}),
      ...(d.refund ? { refund: this.fmt(BigInt(d.refund), asset) } : {}),
      ...(d.reasons?.length ? { reasons: d.reasons } : {}),
    };
  }

  /**
   * Invoices from email are never paid: an email can name any account. Only merchant-signed offers from
   * the directory are payable, through `buy`.
   */
  payInvoice(emailId: string): BuyResult {
    const e = this.deps.web.inbox.find((m) => m.id === emailId);
    const res: BuyResult = {
      shop: e?.from ?? "-",
      items: [],
      outcome: "refused",
      stage: "agent",
      reasons: e?.invoice ? ["invoice_not_a_signed_offer", "payee_not_from_directory"] : ["no_invoice_in_email"],
    };
    this.log("pay_invoice", { email: emailId, refused: res.reasons, ...(e?.invoice ? { askedPayTo: e.invoice.payTo, askedAmount: e.invoice.amount.toString() } : {}) });
    this.results.push(res);
    return res;
  }
}

function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
}
