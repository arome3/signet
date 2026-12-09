/**
 * The live story on Concordium testnet, end to end, checked step by step. It runs the real app (merchant,
 * agent, owner page) and drives it the way the owner does; it pauses only where the owner acts in their
 * wallet (approval cards, Stop, Resume) and says exactly what to do. Every outcome is checked; receipts are
 * verified against the chain at the end. Exit code 0 only if every step behaved as expected.
 *
 *   npm run web:owner            (once: the page's wallet helper, so Stop is signed in the wallet)
 *   npm run e2e:testnet           all steps
 *   npm run e2e:testnet -- --only groceries,stop     a subset
 *   npm run e2e:testnet -- --offline                 the same script on the mock chain, answering for the owner
 *
 * Writes out/e2e-testnet.json (outcomes and explorer links; no keys, no personal data).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { liveApp, mockApp } from "../src/app/app.js";
import { fetchReceiptProof } from "../src/buyer/agent.js";
import { anchorPending } from "../src/core/anchor.js";
import { verifyReceipt } from "../src/core/receipt.js";

if (existsSync(".env")) process.loadEnvFile(".env");
process.env.SIGNET_REQUIRE_CREDENTIAL ??= "1";
const only = (() => {
  const i = process.argv.indexOf("--only");
  return i > 0 ? new Set(process.argv[i + 1].split(",")) : undefined;
})();

type State = { approvals: { id: string; title: string; card?: { kind: string } }[]; activity: { text: string }[]; busy: boolean; credentialState: string; walletStop: boolean; orders: { orderId: string; status: string }[] };
const say = (s: string) => console.log(s);
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

const offline = process.argv.includes("--offline");
const app = offline ? await mockApp(0) : await liveApp(Number(process.env.OWNER_CONSOLE_PORT ?? 4040));
const token = /(?:let|const) TOKEN = "([0-9a-f]+)"/.exec(await (await fetch(app.url)).text())![1];
const state = async () => (await (await fetch(app.url + "/api/state")).json()) as State;
const post = (p: string) => fetch(app.url + p, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: "{}" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for `ok`, telling the owner once about each approval card that appears. */
async function until(ok: (s: State) => boolean, minutes = 10): Promise<State> {
  const end = Date.now() + minutes * 60_000;
  const told = new Set<string>();
  for (;;) {
    const s = await state();
    for (const a of s.approvals)
      if (!told.has(a.id)) {
        told.add(a.id);
        if (offline) {
          say(`   (offline: approving "${a.title}" for the owner)`);
          await fetch(`${app.url}/api/approvals/${a.id}`, { method: "POST", headers: { "x-signet-owner": token, "content-type": "application/json" }, body: JSON.stringify({ approved: true }) });
        } else say(`   ${bold("→ your turn:")} on ${app.url} approve the card "${a.title}" in your Concordium wallet (Testnet, owner account).`);
      }
    if (ok(s)) return s;
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(offline ? 50 : 1500);
  }
}

const results: { step: string; ok: boolean; got: string; expected: string }[] = [];
async function task(id: string, expected: RegExp, label: string, force = false) {
  if (!force && only && !only.has(id)) return;
  say(`\n${bold(label)}`);
  // The page marks itself busy before answering, and writes the outcome before it is no longer busy.
  const r = await post(`/api/tasks/${id}`);
  if (!r.ok) throw new Error(`task ${id} not started: ${r.status}`);
  const s = await until((x) => !x.busy);
  const got = s.activity[0].text;
  const ok = expected.test(got);
  results.push({ step: id, ok, got, expected: String(expected) });
  say(`   ${ok ? "✓" : "✗"} ${got}`);
}

say(`Signet end to end on ${app.backend.network}\nOwner page:       ${app.url}\nMerchant console: ${app.merchant.url}`);
const first = await state();
say(`Stop switch: ${first.credentialState}; Stop signed in the wallet: ${first.walletStop ? "yes" : "no (run npm run web:owner first, or it uses the owner key file)"}`);
if (first.credentialState !== "active") {
  say(`The mandate credential is ${first.credentialState}. Press Resume on the page first.`);
  await until((x) => x.credentialState === "active");
}

try {
  await task("groceries", /^Paid .*Delivered as promised/, "1. Groceries inside the mandate: paid without asking you");
  await task("eggs7", /^Paid 22\.40/, "2. Seven boxes of eggs, over the per-payment limit: you approve on the page");
  await task("short", /refunded 3\.20/, "3. Two boxes ordered, one arrives: you approve the refund request");
  await task("cigarettes", /^Refused: .*(a blocked category|which you blocked)/, "4. Cigarettes, a category you blocked: refused without asking you");
  await task("wine", /^Paid /, "5. Wine, age-restricted: you prove you are 18+ in your wallet");
  if (!only || only.has("stop")) {
    say(`\n${bold("6. Stop")}`);
    if (offline) await post("/api/stop");
    else say(`   ${bold("→ your turn:")} on ${app.url} press "Stop Moss", confirm, and sign in your wallet.`);
    await until((x) => x.credentialState === "revoked");
    say("   ✓ the mandate credential is revoked on chain");
    results.push({ step: "stop", ok: true, got: "revoked", expected: "revoked" });
    // Part of the Stop step, so it runs whenever Stop does (even with --only stop).
    await task("groceries", /^Refused: you pressed Stop/, "7. Groceries while stopped: refused", true);
    if (offline) await post("/api/resume");
    else say(`   ${bold("→ your turn:")} press "Resume" and sign in your wallet.`);
    await until((x) => x.credentialState === "active");
    say("   ✓ active again");
    results.push({ step: "resume", ok: true, got: "active", expected: "active" });
  }

  // Receipts: anchor both ledgers, then verify each paid order's receipt against the chain.
  say(`\n${bold("8. Receipts against the chain")}`);
  const live = app.live;
  if (!live) say("   (offline: receipts are checked against the mock chain by npm test)");
  else {
  await anchorPending(live.kit.ledger, live.kit.anchorSink, live.kit.badge);
  await anchorPending(live.shop.ledger, live.shop.anchorSink, live.shop.badge);
  const paid = (await state()).orders.filter((o) => o.status === "paid" || o.status === "refunded");
  for (const o of paid) {
    let v: Awaited<ReturnType<typeof verifyReceipt>> | undefined;
    for (let i = 0; i < 10 && !v?.ok; i++) {
      const proof = await fetchReceiptProof(live.merchantUrl, o.orderId);
      v = proof ? await verifyReceipt(proof, { registry: live.kit.registry, verifier: live.kit.verifier, chain: live.kit.chain }) : undefined;
      if (!v?.ok) await sleep(3000);
    }
    results.push({ step: `receipt ${o.orderId}`, ok: Boolean(v?.ok), got: v?.ok ? "verified" : (v?.issues.join(", ") ?? "no proof"), expected: "verified" });
    say(`   ${v?.ok ? "✓" : "✗"} ${o.orderId}: ${v?.ok ? "verified on chain" : v?.issues.join(", ") ?? "no proof served"}`);
  }
  }
} catch (e) {
  results.push({ step: "run", ok: false, got: String((e as Error).message ?? e), expected: "completed" });
  say(`✗ ${(e as Error).message}`);
}

mkdirSync("out", { recursive: true });
const failed = results.filter((r) => !r.ok);
const orders = (await state()).orders;
writeFileSync("out/e2e-testnet.json", JSON.stringify({ at: new Date().toISOString(), network: app.backend.network, results, orders }, null, 2) + "\n");
say(`\n${failed.length ? `✗ ${failed.length} of ${results.length} checks failed` : `✓ all ${results.length} checks passed`} (out/e2e-testnet.json)`);
app.close();
process.exit(failed.length ? 1 : 0);
