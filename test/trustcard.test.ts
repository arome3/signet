import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { anchorPending } from "../src/core/anchor.js";
import { hashOf } from "../src/core/canonical.js";
import { nodeEd25519 } from "../src/core/tlog.js";
import { trustCardLink, verifyTrustBundle, type TrustBundle, type TrustDeps } from "../src/core/trustcard.js";
import type { Receipt } from "../src/core/protocol.js";
import { ownerSnapshot } from "../src/owner/snapshot.js";

/** The fuller trust card: receipt, witnessed log, authority at the payment block, and clearing, from one link. */
describe("trust card (GET /r/<receipt-hash>, checked like the public verifier does)", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  const deps = (o: Partial<TrustDeps> = {}): TrustDeps => ({
    registry: s.world.registry(),
    verifier: s.world.verifier(),
    chain: s.world.chainReader(),
    credentials: s.world.credentialReader(),
    witnessVkeys: [s.witness!.vkey],
    ed25519: nodeEd25519,
    ...o,
  });
  const bundleFor = async (receipt: Receipt) => {
    await anchorPending(s.merchantLedger, s.world.anchorSink(s.shop.address), s.shopBadge);
    const r = await fetch(new URL(`/r/${hashOf(receipt)}`, s.shopUrl));
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    return (await r.json()) as TrustBundle;
  };
  const failed = (card: { checks: { check: string; ok: boolean; detail?: string }[] }) => card.checks.filter((c) => !c.ok).map((c) => `${c.check}:${c.detail}`);

  it("short delivery refunded: every check passes, the clearing timeline has a checked step per transaction, and Stop later does not rewrite the past", async () => {
    s = await buildMockScenario({ witness: true, credential: true, walletProofs: true, clearing: { shortDeliver: ["eggs"], appealSeconds: 0 } });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    expect((await s.kit.settleDelivery(o.receipt.orderId)).status).toBe("refunded");
    const bundle = await bundleFor(o.receipt);
    const link = trustCardLink("https://signet.arnen.ai/", hashOf(o.receipt), "https://freshmart.example");
    expect(link).toBe(`https://signet.arnen.ai/r/${hashOf(o.receipt)}?m=https%3A%2F%2Ffreshmart.example`);

    const card = await verifyTrustBundle(bundle, deps(), hashOf(o.receipt));
    expect(failed(card)).toEqual([]);
    expect(card.ok).toBe(true);
    expect(card.checks.map((c) => c.section)).toEqual(expect.arrayContaining(["receipt", "log", "authority", "clearing"]));
    expect(card.witnesses).toHaveLength(1);
    expect(card.credential).toMatchObject({ atPayment: "active", now: "active" });
    expect(card.clearing.map((c) => [c.step, c.status])).toEqual([
      ["paid", "checked"],
      ["delivered", "checked"],
      ["disputed", "shown"],
      ["refunded", "checked"],
    ]);
    expect(card.clearing.find((c) => c.step === "refunded")!.tx).toBe(bundle.clearing!.resolution!.resolution.refundTx);
    expect(card.finality).toBe("final");
    // The owner page knows which receipt each order has, so it can link the trust card.
    expect(ownerSnapshot(s.kitLedger.all, s.signedMandate).orders.find((x) => x.orderId === o.receipt.orderId)!.receipt).toEqual({ hash: hashOf(o.receipt), merchantUrl: s.shopUrl });

    // Ada presses Stop afterwards: the card still shows the credential was active when Kit paid.
    s.stopKit();
    const after = await verifyTrustBundle(bundle, deps(), hashOf(o.receipt));
    expect(after.ok).toBe(true);
    expect(after.credential).toMatchObject({ atPayment: "active", now: "revoked" });
    expect(after.checks.find((c) => c.check === "authority.credential_at_payment")!.detail).toMatch(/revoked since/);
  }, 30_000);

  it("the credential check reads the payment's own block: a payment block after Stop fails it", async () => {
    s = await buildMockScenario({ witness: true, credential: true });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    const bundle = await bundleFor(o.receipt);
    s.stopKit();
    const chain = s.world.chainReader();
    // As if the payment had finalized after the revocation (a later block than it did).
    const late = { ...chain, txBlock: async () => ({ hash: `mock-block-${s.world.height}`, height: s.world.height, time: Date.now() }) };
    const card = await verifyTrustBundle(bundle, deps({ chain: late }));
    expect(failed(card)).toEqual(["authority.credential_at_payment:credential_revoked_at_payment"]);
    // A reader without block-level status reads cannot decide, so the check fails rather than passing.
    const noAt = { ...s.world.credentialReader(), statusAt: undefined };
    expect(failed(await verifyTrustBundle(bundle, deps({ credentials: noAt })))).toEqual(["authority.credential_at_payment:credential_status_at_block_unverifiable"]);
  }, 20_000);

  it("fails what it cannot vouch for: wrong link, no pinned witness, another mandate, a swapped refund", async () => {
    s = await buildMockScenario({ witness: true, credential: true, walletProofs: true, clearing: { shortDeliver: ["eggs"], appealSeconds: 0 } });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    await s.kit.settleDelivery(o.receipt.orderId);
    const bundle = await bundleFor(o.receipt);

    expect(failed(await verifyTrustBundle(bundle, deps(), "00".repeat(32)))).toEqual(["receipt.link:receipt_hash_not_link"]);
    expect(failed(await verifyTrustBundle(bundle, deps({ witnessVkeys: [] })))).toEqual(["log.witness_cosigned:no_witness_pinned"]);
    const other = { ...bundle.mandate!, mandate: { ...bundle.mandate!.mandate, dailyLimit: "999000000" } };
    expect(failed(await verifyTrustBundle({ ...bundle, mandate: other }, deps()))).toEqual(
      expect.arrayContaining(["authority.mandate_matches_receipt:mandate_not_the_receipts", "authority.credential_at_payment:mandate_not_shown"]),
    );
    // The merchant points the refund at its own earlier payment transaction: the chain says otherwise.
    const swapped = structuredClone(bundle);
    swapped.clearing!.resolution!.resolution.refundTx = o.receipt.txHash;
    const card = await verifyTrustBundle(swapped, deps());
    expect(failed(card)).toEqual(expect.arrayContaining(["clearing.refund_on_chain:refund_does_not_match"]));
    expect(card.clearing.find((c) => c.step === "refunded")!.status).toBe("failed");
    // A checkpoint from another log (its own key, never cosigned) does not cover the receipt.
    const forged = { ...bundle, log: { ...bundle.log!, note: bundle.log!.note.split("\n\n")[0] + "\n\n" + bundle.log!.note.split("\n\n")[1].split("\n")[0] + "\n" } };
    expect(failed(await verifyTrustBundle(forged, deps()))).toEqual(["log.witness_cosigned:not_cosigned_by_a_pinned_witness", "log.checkpoint_anchored:anchor_is_not_this_checkpoint"]);
    expect(failed(await verifyTrustBundle({ not: "a bundle" }, deps()))).toEqual(["receipt.link:not_a_trust_bundle"]);
  }, 30_000);

  it("pay on delivery: the hold and the capture are each checked on chain", async () => {
    s = await buildMockScenario({ witness: true, clearing: { payOnDelivery: true, shortDeliver: ["eggs"] } });
    const o = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 2 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    expect((await s.kit.settleDelivery(o.receipt.orderId)).status).toBe("paid_on_delivery");
    const bundle = await bundleFor(o.receipt);
    const card = await verifyTrustBundle(bundle, deps());
    // Kit's default mandate in this scenario has no credential, so only that check stays unproven.
    expect(failed(card)).toEqual(["authority.credential_at_payment:mandate_has_no_credential"]);
    expect(card.clearing.map((c) => [c.step, c.status])).toEqual([
      ["held", "checked"],
      ["delivered", "checked"],
      ["captured", "checked"],
      ["released", "shown"],
    ]);
    const greedy = structuredClone(bundle);
    greedy.clearing!.hold!.captured = o.receipt.paid; // claims it captured the whole hold
    expect(failed(await verifyTrustBundle(greedy, deps()))).toEqual(expect.arrayContaining(["clearing.capture_on_chain:capture_does_not_match"]));
  }, 30_000);

  it("an external (EVM key) agent: its CIS-8 binding stands in for the badge and, unchanged since the payment, for the credential", async () => {
    s = await buildMockScenario({ witness: true, externalAgent: {} });
    const b = s.base!;
    const o = await b.buyer.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }]);
    expect(o.status).toBe("paid");
    if (o.status !== "paid") return;
    const bundle = await bundleFor(o.receipt);
    const ext = { external: s.world.externalKeyReader() };
    const card = await verifyTrustBundle(bundle, deps(ext), hashOf(o.receipt));
    expect(failed(card)).toEqual([]);
    expect(card.checks.map((c) => c.check)).toEqual(expect.arrayContaining(["authority.buyer_key", "authority.binding_at_payment"]));
    expect(card.checks.map((c) => c.check)).not.toContain("authority.credential_at_payment");
    // No CIS-8 reader: the key cannot be checked, so it fails (never passes).
    expect(failed(await verifyTrustBundle(bundle, deps()))).toEqual(
      expect.arrayContaining(["authority.buyer_key:external_key_unverifiable", "receipt.payer_bound_to_buyer:payer_not_buyer_account"]),
    );
    // The owner revokes the binding (Stop for an external agent): its state at payment can no longer be read.
    s.world.revokeExternalKey(s.ada.address, b.key);
    expect(failed(await verifyTrustBundle(bundle, deps(ext)))).toEqual(expect.arrayContaining(["authority.binding_at_payment:external_key_not_bound"]));
  }, 30_000);

  it("404 for an unknown receipt, 400 for a malformed hash", async () => {
    s = await buildMockScenario({});
    expect((await fetch(new URL(`/r/${"ab".repeat(32)}`, s.shopUrl))).status).toBe(404);
    expect((await fetch(new URL(`/r/not-a-hash`, s.shopUrl))).status).toBe(400);
  });
});
