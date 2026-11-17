import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchReceiptProof } from "../src/buyer/agent.js";
import { anchorPending } from "../src/core/anchor.js";
import { hashOf } from "../src/core/canonical.js";
import { complaintHash, type ClearingRecord, type Complaint, type Resolution } from "../src/core/clearing.js";
import { AutoConsent } from "../src/core/consent.js";
import { buildDisputeFile, DISPUTE_CHECK_LABELS, disputeHash, verifyDisputeFile, type DisputeFile, type DisputeVerification } from "../src/core/dispute.js";
import { signAs } from "../src/core/signing.js";
import { OwnerConsole } from "../src/owner/console.js";
import type { AccountProver } from "../src/core/types.js";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";

const failed = (v: DisputeVerification) => v.checks.filter((c) => !c.ok).map((c) => c.check);
const clone = (f: DisputeFile) => structuredClone(f);

describe("dispute file: portable, signed, independently verifiable", () => {
  let s: Scenario;
  const ids = { paid: "", approved: "", short: "" };
  let deps: Parameters<typeof verifyDisputeFile>[1];
  let kitSigner: AccountProver;
  let shopSigner: AccountProver;
  const agentFile = async (id: string) => {
    const clearing = (await (await fetch(new URL(`/orders/${id}/clearing`, s.shopUrl))).json()) as ClearingRecord;
    return buildDisputeFile(s.kitLedger, id, { side: "agent", badge: s.kitBadge, mandate: s.signedMandate, receiptProof: await fetchReceiptProof(s.shopUrl, id), clearing, signer: kitSigner });
  };
  const merchantFile = (id: string) =>
    buildDisputeFile(s.merchantLedger, id, { side: "merchant", badge: s.shopBadge, clearing: s.shopView().clearing().find((c) => c.record.orderId === id)?.record, signer: shopSigner });
  const files: Record<string, DisputeFile> = {};

  beforeAll(async () => {
    s = await buildMockScenario({ clearing: { shortDeliver: ["eggs"] } });
    kitSigner = s.world.prover(s.kitAccount.address);
    shopSigner = s.world.prover(s.shop.address);
    deps = { registry: s.world.registry(), verifier: s.world.verifier(), chain: s.world.chainReader() };
    const buy = async (items: { sku: string; qty: number }[]) => {
      const o = await s.kit.purchase(s.shopUrl, items);
      if (o.status !== "paid") throw new Error(`not paid: ${o.reasons.join(",")}`);
      return o.receipt.orderId;
    };
    ids.paid = await buy([{ sku: "bread", qty: 1 }, { sku: "milk", qty: 2 }]);
    ids.short = await buy([{ sku: "eggs", qty: 2 }]);
    expect((await s.kit.settleDelivery(ids.short)).status).toBe("refunded");
    // 12.5 USDR spent today: 45 more is over the per-payment and the daily limit, so Ada is asked and signs.
    ids.approved = await buy([{ sku: "champagne", qty: 1 }]);
    await s.kit.settleDelivery(ids.paid);
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);
    await anchorPending(s.kitLedger, s.world.anchorSink(s.kitAccount.address), s.kitBadge);
    for (const [k, id] of Object.entries(ids)) {
      files[`agent:${k}`] = await agentFile(id);
      files[`merchant:${k}`] = await merchantFile(id);
    }
  });
  afterAll(() => s.close());

  it("a paid order inside the mandate: every check passes, from either side", async () => {
    for (const side of ["agent", "merchant"]) {
      const v = await verifyDisputeFile(files[`${side}:paid`], deps);
      expect(failed(v), side).toEqual([]);
      expect(v.ok).toBe(true);
      expect(v.findings).toMatchObject({ authorised: "within_mandate", delivery: "in_full", outcome: "none", paid: { amount: "6100000", asset: "USDR" } });
      expect(v.checks.find((c) => c.check === "owner_approval")?.detail).toBe("not needed");
      for (const c of v.checks) expect(DISPUTE_CHECK_LABELS[c.check], c.check).toBeTruthy();
    }
  });

  it("an over-limit order the owner approved: the approval is bound to this order and amount", async () => {
    for (const side of ["agent", "merchant"]) {
      const f = files[`${side}:approved`];
      expect(f.authorisation.approval?.ownerSignature?.account).toBe(s.ada.address);
      const v = await verifyDisputeFile(f, deps);
      expect(failed(v), side).toEqual([]);
      expect(v.findings.authorised).toBe("owner_approved");
      expect(v.checks.find((c) => c.check === "within_mandate")?.detail).toMatch(/per_payment_limit_exceeded/);
    }
    // Without the approval the same file does not show an authorised payment.
    const f = clone(files["agent:approved"]);
    delete f.authorisation.approval;
    const v = await verifyDisputeFile(f, deps);
    expect(failed(v)).toContain("owner_approval");
    expect(v.findings.authorised).toBe("not_shown");
  });

  it("a short delivery: the signed note shows it, the owner approved the complaint, the refund is on chain", async () => {
    for (const side of ["agent", "merchant"]) {
      const v = await verifyDisputeFile(files[`${side}:short`], deps);
      expect(failed(v), side).toEqual([]);
      expect(v.findings).toMatchObject({ delivery: "short", failed: ["missing:eggs:1"], shortfallValue: "3200000", outcome: "refunded", refund: { amount: "3200000", by: "merchant" } });
      expect(v.checks.map((c) => c.check)).toEqual(expect.arrayContaining(["delivery_note_signed", "complaint_approved_by_owner", "resolution_signed", "refund_on_chain"]));
    }
  });

  it("carries no private records and no personal data", () => {
    for (const [ledger, f] of [[s.kitLedger, files["agent:short"]], [s.merchantLedger, files["merchant:short"]]] as const) {
      const text = JSON.stringify(f);
      expect(text).not.toMatch(/1995-04-12|19950412/);
      for (const e of f.ledger.entries) {
        const p = ledger.privateRecord(e.seq);
        if (p) expect(text).not.toContain(p.nonce);
      }
    }
  });

  // Each tamper is re-signed by the exporter (a dishonest exporter), so the check named must catch it on its own.
  const TAMPERS: { name: string; file: string; change: (f: DisputeFile) => void; fails: string[] }[] = [
    { name: "raise a mandate limit", file: "agent:approved", change: (f) => (f.authorisation.mandate!.mandate.perPaymentLimit = "999000000"), fails: ["mandate_signed_by_owner", "mandate_published_on_badge", "receipt_matches_order", "evidence_pack_matches"] },
    { name: "change an order line", file: "agent:short", change: (f) => (f.offer!.order.lines[0].qty = 1), fails: ["order_matches_offer"] },
    { name: "change the order and its hash", file: "agent:short", change: (f) => { f.offer!.order.lines[0].qty = 1; f.offer!.order.total = "3200000"; f.offer!.orderHash = hashOf(f.offer!.order); }, fails: ["merchant_signed_offer", "receipt_matches_order", "delivery_note_signed", "complaint_approved_by_owner", "resolution_signed", "refund_on_chain"] },
    { name: "change the approved amount's text", file: "merchant:approved", change: (f) => (f.authorisation.approval!.textHash = "00".repeat(32)), fails: ["owner_approval", "ledger_matches_file"] },
    { name: "change the amount on the receipt", file: "agent:paid", change: (f) => (f.receiptProof!.receipt.paid = "1"), fails: ["receipt.receipt_signature", "receipt.entry_commits_to_receipt", "receipt.payment_on_chain", "receipt_matches_order"] },
    { name: "point the payment at another transaction", file: "agent:paid", change: (f) => (f.payment!.txHash = files["agent:short"].payment!.txHash), fails: ["receipt_matches_order"] },
    { name: "claim the delivery was short when it was not", file: "merchant:paid", change: (f) => (f.clearing!.record.delivery!.note.lines[0].qty = 0), fails: ["delivery_note_signed"] },
    { name: "swap the refund transaction", file: "merchant:short", change: (f) => (f.clearing!.record.resolution!.resolution.refundTx = f.payment!.txHash), fails: ["resolution_signed", "refund_on_chain"] },
    { name: "inflate the complaint", file: "agent:short", change: (f) => (f.clearing!.record.complaint!.refund = "6400000"), fails: ["complaint_approved_by_owner", "resolution_signed"] },
    { name: "edit a log entry", file: "agent:paid", change: (f) => (f.ledger.entries.find((e) => e.type === "mandate_check")!.data.decision = "allow!"), fails: ["ledger_entries_intact"] },
    { name: "drop an inclusion proof", file: "merchant:paid", change: (f) => f.ledger.proofs.pop(), fails: ["ledger_anchored"] },
    { name: "change the evidence pack's order", file: "agent:paid", change: (f) => (f.evidence!.orderId = "ord_other"), fails: ["evidence_pack_matches"] },
  ];

  for (const t of TAMPERS) {
    it(`tamper: ${t.name} -> ${t.fails.join(", ")}`, async () => {
      const f = clone(files[t.file]);
      t.change(f);
      // Unsigned change: the export signature breaks too.
      expect(failed(await verifyDisputeFile(f, deps))).toEqual(expect.arrayContaining(["export_signature", ...t.fails]));
      const signer = f.exporter.side === "agent" ? kitSigner : shopSigner;
      f.signature = await signAs(signer, "signet-dispute", { disputeHash: disputeHash(f) });
      const v = await verifyDisputeFile(f, deps);
      expect(v.ok).toBe(false);
      expect(failed(v).sort()).toEqual([...t.fails].sort());
    });
  }

  it("the owner page serves it per order as a download (unsigned unless the backend signs it)", async () => {
    const page = new OwnerConsole({ agentName: "Kit", network: "test", decimals: 6, mandate: s.signedMandate, ledger: () => s.kitLedger, credentialStatus: async () => "none" });
    const url = await page.start(0);
    try {
      const r = await fetch(`${url}/dispute/${ids.short}`);
      expect(r.headers.get("content-disposition")).toBe(`attachment; filename="signet-dispute-${ids.short}.json"`);
      const f = (await r.json()) as DisputeFile;
      expect(f).toMatchObject({ kind: "signet-dispute-file", orderId: ids.short, exporter: { side: "agent", badge: s.kitBadge } });
      expect(f.signature).toBeUndefined();
      expect((await fetch(`${url}/dispute/ord_nope`)).status).toBe(404);
    } finally {
      page.close();
    }
  });

  it("the export signature must come from the exporter's badge, and fails closed when absent or unreadable", async () => {
    const f = clone(files["agent:paid"]);
    f.signature = await signAs(s.world.prover(s.arbiter.address), "signet-dispute", { disputeHash: disputeHash(f) });
    expect(failed(await verifyDisputeFile(f, deps))).toEqual(["export_signature"]);
    delete f.signature;
    expect((await verifyDisputeFile(f, deps)).checks.find((c) => c.check === "export_signature")?.detail).toBe("unsigned");
    expect(await verifyDisputeFile({ hello: 1 }, deps)).toMatchObject({ ok: false, checks: [{ check: "file_format", ok: false }] });
    // A chain that cannot be read is a failure, not a pass.
    const offline = { ...deps, chain: { network: deps.chain.network, registeredData: async () => undefined, transfers: async () => undefined } };
    expect(failed(await verifyDisputeFile(files["agent:short"], offline))).toEqual(expect.arrayContaining(["receipt.anchor_on_chain", "receipt.payment_on_chain", "refund_on_chain", "ledger_anchored"]));
  });
});

describe("dispute file: wallet approvals and arbiter rulings", () => {
  let s: Scenario;
  afterAll(() => s?.close());

  it("an approval given in the owner's wallet verifies with a presentation checker, and is unverifiable without one", async () => {
    s = await buildMockScenario({ walletProofs: true, clearing: {} });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "champagne", qty: 1 }]);
    expect(o.status).toBe("paid");
    const id = (o as { receipt: { orderId: string } }).receipt.orderId;
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);
    await anchorPending(s.kitLedger, s.world.anchorSink(s.kitAccount.address), s.kitBadge);
    const clearing = (await (await fetch(new URL(`/orders/${id}/clearing`, s.shopUrl))).json()) as ClearingRecord;
    const f = await buildDisputeFile(s.kitLedger, id, { side: "agent", badge: s.kitBadge, mandate: s.signedMandate, receiptProof: await fetchReceiptProof(s.shopUrl, id), clearing, signer: s.world.prover(s.kitAccount.address) });
    expect(f.authorisation.approval?.method).toBe("concordium-wallet");
    const deps = { registry: s.world.registry(), verifier: s.world.verifier(), chain: s.world.chainReader() };
    const withChecker = await verifyDisputeFile(f, { ...deps, checker: s.world.presentationChecker() });
    expect(failed(withChecker)).toEqual([]);
    expect(withChecker.findings.authorised).toBe("owner_approved");
    const browser = await verifyDisputeFile(f, deps);
    expect(browser.checks.find((c) => c.check === "owner_approval")).toMatchObject({ ok: false, detail: "approval_unverifiable" });
  });

  it("a ruling counts only when the reader trusts the arbiter who signed it", async () => {
    s?.close();
    s = await buildMockScenario({ clearing: {} });
    const o = (await s.kit.purchase(s.shopUrl, [{ sku: "wine", qty: 1 }])) as { status: string; receipt: { orderId: string } };
    expect(o.status).toBe("paid");
    const id = o.receipt.orderId;
    const rec = (await (await fetch(new URL(`/orders/${id}/clearing`, s.shopUrl))).json()) as ClearingRecord;
    const complaint: Complaint = { v: 1, orderId: id, orderHash: rec.orderHash, failed: ["condition:broken"], refund: "12000000", asset: "USDR", evidence: ["ab".repeat(32)], filedAt: new Date().toISOString() };
    const approval = await new AutoConsent(true, s.world.prover(s.ada.address)).request({ orderId: id, orderHash: complaintHash(complaint), agent: s.kitBadge, owner: s.ada.address, merchantBadge: s.shopBadge, amount: 12_000_000n, asset: "USDR", summary: "broken", reasons: [] });
    const post = (path: string, body: unknown) => fetch(new URL(path, s.shopUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(((await (await post(`/orders/${id}/complaint`, { complaint, approval })).json()) as ClearingRecord).state).toBe("disputed");
    const ruling: Resolution = { v: 1, orderId: id, orderHash: rec.orderHash, complaintHash: complaintHash(complaint), outcome: "refunded", refund: "6000000", by: "arbiter", reason: "photo shows breakage; half refund", decidedAt: new Date().toISOString() };
    expect((await post(`/orders/${id}/ruling`, { resolution: ruling, signature: await signAs(s.world.prover(s.arbiter.address), "signet-resolution", ruling) })).status).toBe(200);
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);

    const f = await buildDisputeFile(s.merchantLedger, id, { side: "merchant", badge: s.shopBadge, clearing: s.shopView().clearing().find((c) => c.record.orderId === id)?.record, signer: s.world.prover(s.shop.address) });
    expect(f.clearing?.complaintApproval?.ownerSignature?.account).toBe(s.ada.address);
    const deps = { registry: s.world.registry(), verifier: s.world.verifier(), chain: s.world.chainReader() };
    const untrusted = await verifyDisputeFile(f, deps);
    expect(failed(untrusted)).toEqual(["resolution_signed"]);
    expect(untrusted.checks.find((c) => c.check === "resolution_signed")?.detail).toBe(`arbiter_not_trusted:${s.arbiter.address}`);
    const trusted = await verifyDisputeFile(f, { ...deps, arbiters: [s.arbiter.address] });
    expect(failed(trusted)).toEqual([]);
    expect(trusted.findings).toMatchObject({ delivery: "in_full", outcome: "refunded", refund: { amount: "6000000", by: "arbiter" } });
  });
});
