import fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sign as edSign } from "node:crypto";
import { buildMockScenario, FARM_BOX, USDR, type Scenario } from "../demo/scenario.js";
import { canonicalJson } from "../src/core/canonical.js";
import { SignetBuyer } from "../src/buyer/agent.js";
import { AutoConsent } from "../src/core/consent.js";
import { generateHolderKey } from "../src/core/credential.js";
import type { Delegation } from "../src/core/delegation.js";
import { AuditLedger } from "../src/core/ledger.js";
import { orderMemo } from "../src/core/memo.js";
import type { Order } from "../src/core/protocol.js";

/**
 * Model-based check of the real code (merchant, agents, mock chain): fast-check generates command
 * sequences (single and concurrent purchases by Kit and its sub-agent Scout, Stop, Resume, merchant
 * restarts, replays of a captured payment) and after every step checks the safety properties against
 * CHAIN TRUTH (the transfers that actually settled), not against what any agent believes.
 *
 * The agents are compromised: both lie to themselves that they have spent nothing, and Scout reads a
 * chain view with Kit's payments erased. The owner declines every approval. So every limit below is
 * enforced by the merchant and the chain alone.
 *
 *   P1 no order is paid twice, and every payment pays exactly a quoted order's total (memo = order hash)
 *   P2 no payment exceeds the per-payment limit (Kit 20, Scout's slice 10)
 *   P3 all payments of the day stay within the shared daily budget (50), Scout's within its slice (15)
 *   P4 nothing settles while the owner's Stop is on
 *   P5 nothing in a blocked category (tobacco) is ever paid; Scout only pays for groceries
 */
const SKUS = ["bread", "milk", "eggs", "wine", "champagne", "cigarettes"] as const;
const LIMIT = { perPayment: USDR(20), daily: USDR(50), scoutPerPayment: USDR(10), scoutDaily: USDR(15) };

type Who = "kit" | "scout";
type Cmd =
  | { t: "buy"; who: Who; sku: (typeof SKUS)[number]; qty: number }
  | { t: "both"; a: { who: Who; sku: (typeof SKUS)[number]; qty: number }; b: { who: Who; sku: (typeof SKUS)[number]; qty: number } }
  | { t: "stop" }
  | { t: "resume" }
  | { t: "restart" }
  | { t: "replay" };

const buyArb = fc.record({ who: fc.constantFrom<Who>("kit", "scout"), sku: fc.constantFrom(...SKUS), qty: fc.integer({ min: 1, max: 8 }) });
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 6, arbitrary: buyArb.map((b) => ({ t: "buy" as const, ...b })) },
  { weight: 3, arbitrary: fc.record({ a: buyArb, b: buyArb }).map((x) => ({ t: "both" as const, ...x })) },
  { weight: 1, arbitrary: fc.constant({ t: "stop" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "resume" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "restart" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "replay" as const }) },
);

async function world(dir: string, o: { honest?: boolean } = {}) {
  const s = await buildMockScenario({ credential: true, spendProof: true, approve: false, mandate: { maxDelegationDepth: 1 }, shopStateFile: join(dir, "shop.json") });
  // Scout: a sub-agent with a slice of Ada's authority (15 a day, 10 a payment, groceries only).
  const acct = s.world.createAccount("agent", { dob: "1995-04-12" });
  const badge = s.world.registerAgent(s.ada.address, { agentWallet: acct.address });
  s.world.mint(acct.address, "USDR", USDR(150));
  const key = generateHolderKey();
  const root = s.signedMandate.mandate;
  const sub: Omit<Delegation, "v" | "parent" | "delegator"> = {
    delegate: badge, holderKey: key.publicKey,
    perPaymentLimit: LIMIT.scoutPerPayment.toString(), dailyLimit: LIMIT.scoutDaily.toString(), hardLimit: USDR(20).toString(),
    allowedCategories: ["groceries"], blockedCategories: root.blockedCategories, consentCategories: root.consentCategories, merchants: [], maxDepth: 0,
    spendFrom: { nonce: s.world.nextNonce(acct.address).toString(), height: s.world.height.toString() }, validUntil: root.validUntil,
  };
  // Kit delegates properly: signed, and the 15 a day reserved on chain by Kit's own account.
  const hired = await s.kit.delegate(sub);
  if (hired.issues.length) throw new Error(hired.issues.join());
  const signed = hired.chain.at(-1)!;
  const reader = s.world.spendReader();
  const scout = new SignetBuyer({
    badge, mandate: s.signedMandate, prover: s.world.prover(acct.address), attributes: s.world.attributeProver(acct.address),
    rail: s.world.rail(acct.address), registry: s.world.registry(), verifier: s.world.verifier(),
    consent: new AutoConsent(false, s.world.prover(s.ada.address)), ledger: new AuditLedger(), directory: s.directoryCfg,
    credential: { reader: s.world.credentialReader(), holderPrivateKey: key.privateKey },
    // Compromised: its own view of the chain has Kit's payments erased.
    spendReader: { nextNonce: (x: string) => reader.nextNonce(x), accountTx: async (h: string) => { const t = await reader.accountTx(h); return t && { ...t, transfers: [] }; } },
    delegation: { chain: [signed], ancestorSpendProofs: async () => [(await s.kit.ownSpendProof())!] },
  });
  // Compromised: both agents believe they have spent and reserved nothing.
  for (const b of (o.honest ? [] : [s.kit, scout]) as unknown as Record<string, unknown>[]) {
    b.spentToday = () => 0n;
    b.reservedToday = () => 0n;
    b.paymentsLastHour = () => 0;
  }
  // Capture Kit's last payment request, to replay it.
  let last: { url: string; init?: RequestInit } | undefined;
  const k = s.kit as unknown as { f: typeof fetch };
  const inner = k.f;
  k.f = (async (url: URL | string, init?: RequestInit) => {
    if (String(url).endsWith("/pay")) last = { url: String(url), init };
    return inner(url, init);
  }) as typeof fetch;
  return { s, scout, scoutAccount: acct.address, lastPay: () => last, stateFile: join(dir, "shop.json") };
}

describe("model-based check of the real code: safety holds for any interleaving, with compromised agents", () => {
  it.each([["compromised", false], ["honest", true]] as const)("P1-P5 against chain truth, over random command sequences (%s agents)", async (_label, honest) => {
    // Not vacuous: across the runs, both agents really paid and the merchant really refused over limits.
    const seen = { kitPaid: 0, scoutPaid: 0, refusals: new Map<string, number>() };
    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 10 }), async (cmds) => {
        const dir = mkdtempSync(join(tmpdir(), "signet-model-"));
        const w = await world(dir, { honest });
        const { s } = w;
        let stopped = false;
        try {
          const buy = async (b: { who: Who; sku: string; qty: number }) => {
            const o = await (b.who === "kit" ? s.kit : w.scout).purchase(s.shopUrl, [{ sku: b.sku, qty: b.qty }]).catch(() => undefined);
            if (o?.status === "paid") seen[b.who === "kit" ? "kitPaid" : "scoutPaid"]++;
            else for (const r of o?.reasons ?? ["threw"]) seen.refusals.set(r.split(":")[0], (seen.refusals.get(r.split(":")[0]) ?? 0) + 1);
          };
          for (const c of cmds) {
            const before = s.world.transfers.size;
            const stoppedThroughout = stopped && c.t !== "resume";
            if (c.t === "buy") await buy(c);
            else if (c.t === "both") await Promise.all([buy(c.a), buy(c.b)]);
            else if (c.t === "stop") (s.stopKit(), (stopped = true));
            else if (c.t === "resume") (s.restoreKit(), (stopped = false));
            else if (c.t === "restart") await s.restartShop();
            else if (c.t === "replay") {
              const l = w.lastPay();
              if (l) await fetch(l.url, l.init).catch(() => undefined);
            }
            // P4: while Stop is on, nothing new settles.
            if (stoppedThroughout) expect(s.world.transfers.size, `settled after Stop: ${JSON.stringify(cmds)}`).toBe(before);
            check(w, cmds);
          }
        } finally {
          s.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: Number(process.env.MODEL_RUNS ?? 40) },
    );
    if (process.env.MODEL_STATS) console.log(seen);
    expect(seen.kitPaid).toBeGreaterThan(0);
    expect(seen.scoutPaid).toBeGreaterThan(0);
    expect(seen.refusals.size).toBeGreaterThan(3);
  }, 300_000);
});

function check(w: Awaited<ReturnType<typeof world>>, cmds: Cmd[]) {
  const { s } = w;
  const payers = new Set([s.kitAccount.address, w.scoutAccount]);
  const pays = [...s.world.transfers.values()].filter((t) => payers.has(t.from) && t.to === s.shop.address);
  // The merchant's quoted orders (persisted), keyed by the memo their payment must carry.
  const orders = new Map<string, Order>();
  try {
    const st = JSON.parse(readFileSync(w.stateFile, "utf8")) as { orders: Record<string, { order: Order; orderHash: string }> };
    for (const p of Object.values(st.orders)) orders.set(orderMemo(p.orderHash), p.order);
  } catch {
    /* no order yet */
  }
  const ctx = JSON.stringify(cmds);
  const memos = new Set<string>();
  let total = 0n;
  let scoutTotal = 0n;
  for (const t of pays) {
    const amount = BigInt(t.amount);
    const o = t.memo ? orders.get(t.memo) : undefined;
    // P1
    expect(o, `payment without a quoted order: ${ctx}`).toBeDefined();
    expect(memos.has(t.memo!), `order paid twice: ${ctx}`).toBe(false);
    memos.add(t.memo!);
    expect(amount, `paid other than the order total: ${ctx}`).toBe(BigInt(o!.total));
    // P2
    expect(amount <= LIMIT.perPayment, `over the per-payment limit: ${ctx}`).toBe(true);
    // P5
    expect(o!.categories.includes("tobacco"), `paid for tobacco: ${ctx}`).toBe(false);
    total += amount;
    if (t.from === w.scoutAccount) {
      scoutTotal += amount;
      expect(amount <= LIMIT.scoutPerPayment, `Scout over its per-payment slice: ${ctx}`).toBe(true);
      expect(o!.categories.every((c) => c === "groceries"), `Scout paid outside groceries: ${ctx}`).toBe(true);
    }
  }
  // P3
  expect(total <= LIMIT.daily, `over the shared daily budget (${total}): ${ctx}`).toBe(true);
  expect(scoutTotal <= LIMIT.scoutDaily, `Scout over its daily slice (${scoutTotal}): ${ctx}`).toBe(true);
}

describe("directed: the root pays after its sub-agent spent", () => {
  // F1 (found by this model, 18 Nov 2026; fixed by reservation): honest Kit + Scout used to reach 51.20
  // against a 50.00 daily limit, because a root payment did not count its sub-agents. Now Scout's slice is
  // reserved out of Kit's budget on chain, so Kit's second 19.20 needs the owner (who says no).
  it("one budget holds when Kit pays after Scout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signet-model-"));
    const w = await world(dir, { honest: true });
    try {
      const r = [];
      r.push((await w.scout.purchase(w.s.shopUrl, [{ sku: "eggs", qty: 3 }])).status);
      r.push((await w.scout.purchase(w.s.shopUrl, [{ sku: "eggs", qty: 1 }])).status);
      r.push((await w.s.kit.purchase(w.s.shopUrl, [{ sku: "eggs", qty: 6 }])).status);
      const last = await w.s.kit.purchase(w.s.shopUrl, [{ sku: "eggs", qty: 6 }]);
      r.push(last.status === "paid" ? "paid" : last.reasons.join(","));
      check(w, []);
    } finally {
      w.s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("directed F2: two merchants at once on one spend proof (fixed: payments are bound to the next nonce)", () => {
  // Kit has spent 38.40 of 50. A compromised Kit drops its own payment lock and fires 9.60 at FreshMart and
  // 6.40 at FarmBox at the same moment: each fits alone, together they would reach 54.40.
  async function setup() {
    const s = await buildMockScenario({ spendProof: true, approve: false, extraShops: [FARM_BOX] });
    for (let i = 0; i < 2; i++) expect((await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 6 }])).status).toBe("paid");
    // Compromised: no payment lock, and it ignores its own reservations (it still states settled spending truthfully).
    (s.kit as unknown as { payLock: { run: <T>(f: () => Promise<T>) => Promise<T> } }).payLock = { run: (f) => f() };
    (s.kit as unknown as { reservedToday: () => bigint }).reservedToday = () => 0n;
    // Slow finality, so both merchants check before either payment lands: the race is real.
    s.world.settleLatencyMs = 150;
    return s;
  }
  const spentOnChain = (s: Scenario) =>
    [...s.world.transfers.values()].filter((t) => t.from === s.kitAccount.address).reduce((a, t) => a + BigInt(t.amount), 0n);

  it("both signed on the same nonce: the chain finalizes only one", async () => {
    const s = await setup();
    try {
      const r = await Promise.all([s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 3 }]), s.kit.purchase(s.extra.farmbox.url, [{ sku: "vegbox", qty: 1 }])]);
      expect(r.filter((o) => o.status === "paid")).toHaveLength(1);
      expect(spentOnChain(s) <= LIMIT.daily).toBe(true);
    } finally {
      s.close();
    }
  });

  it("the second signed one nonce ahead: the merchant refuses it (its proof cannot cover the first)", async () => {
    const s = await setup();
    const rail = (s.kit as unknown as { cfg: { rail: { createPayment: (r: unknown) => Promise<{ payload: { signedTransaction: Record<string, string>; signature: string } }> } } }).cfg.rail;
    const create = rail.createPayment.bind(rail);
    let calls = 0;
    rail.createPayment = async (req) => {
      const p = await create(req);
      if (calls++ === 1) {
        const tx = p.payload.signedTransaction;
        tx.accountNonce = (BigInt(tx.accountNonce) + 1n).toString();
        p.payload.signature = edSign(null, Buffer.from(canonicalJson(tx)), (s.world.mustAccount(s.kitAccount.address) as unknown as { priv: Parameters<typeof edSign>[2] }).priv).toString("hex");
      }
      return p;
    };
    try {
      const r = await Promise.all([s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 3 }]), s.kit.purchase(s.extra.farmbox.url, [{ sku: "vegbox", qty: 1 }])]);
      const reasons = r.flatMap((o) => (o.status === "paid" ? [] : o.reasons));
      expect(r.filter((o) => o.status === "paid").length).toBeLessThanOrEqual(1);
      expect(reasons.some((x) => x === "payment_nonce_not_next" || x.startsWith("settlement_failed"))).toBe(true);
      expect(spentOnChain(s) <= LIMIT.daily).toBe(true);
    } finally {
      s.close();
    }
  });
});
