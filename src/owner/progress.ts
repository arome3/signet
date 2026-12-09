import type { LedgerEntry } from "../core/ledger.js";
import { money, reasonList } from "./words.js";

/**
 * What the agent is doing right now, in the owner's words, read from the ledger entries it writes as it goes.
 * The owner page shows it live, so the quiet stretches of a purchase (the approval request being written on
 * chain before the card appears, the payment waiting for finality) say what is happening instead of nothing.
 */
export interface ProgressStep {
  text: string;
  /** done: happened; now: in progress; bad: refused or declined; you: waiting for the owner. */
  state: "done" | "now" | "bad" | "you";
  /** The Concordium part doing the work in this step (Agent Registry, Verify & Access, ...), for the owner and judges alike. */
  chip?: string;
  /** A transaction to look at on the explorer (the payment, the anchored approval request). */
  link?: string;
}

export interface Progress {
  task: string;
  since: string;
  ended?: string;
  /** The task's own one-line result, once it has ended. */
  result?: string;
  ok?: boolean;
  steps: ProgressStep[];
  /** The order to open when it is done (the last one the task touched). */
  orderId?: string;
  /** The task's id, so the page can offer "Try again". */
  taskId?: string;
  /**
   * What the agent is about to do, as soon as it knows (about a second in): the price and shop, and what the
   * owner's rules mean for it. Shown before anything happens, so an ask is never a surprise.
   */
  intent?: { amount: string; shop?: string; expect?: "pay" | "ask" | "refuse"; why?: string; todayAfter?: string };
  /** When it went wrong: the one thing the owner can do about it. */
  /** topup: the wallet is short; retry: Concordium or the shop did not answer; missed: the owner did not answer in time. */
  fix?: "topup" | "retry" | "missed";
}

/** Refusals the owner can do something about: top up the agent, or try again once Concordium answers. */
const TOPUP = new Set(["asset_insufficient_funds"]);
const RETRY = new Set(["registry_unreachable", "registry_read_failed", "spend_proof_unverifiable", "payment_invalid", "asset_unverifiable", "credential_unverifiable"]);
/** The payment was sent but its outcome is not known: never say "no money moved", never offer to try again. */
const unknownOutcome = (r: string) => r === "payment_outcome_unknown" || /^status_5\d\d$/.test(r);

const MAX_STEPS = 8;

export function progressOf(
  run: { task: string; taskId?: string; since: string; ended?: string; result?: string; ok?: boolean },
  entries: readonly LedgerEntry[],
  opts: { decimals: number; waitingForOwner: boolean; explorer?: (tx: string) => string },
): Progress {
  const since = Date.parse(run.since);
  const mine = entries.filter((e) => Date.parse(e.ts) >= since - 1000).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
  const brand = new Map<string, string>();
  const steps: ProgressStep[] = [];
  const amt = (d: Record<string, unknown>) => (typeof d.amount === "string" || typeof d.total === "string" ? money(String(d.amount ?? d.total), opts.decimals, String(d.asset ?? "")) : "");
  const shop = (e: LedgerEntry) => (e.orderId && brand.get(e.orderId)) || "the shop";
  const Shop = (e: LedgerEntry) => cap(shop(e));
  const link = (tx: unknown) => (typeof tx === "string" && tx && opts.explorer ? opts.explorer(tx) : undefined);
  let orderId: string | undefined;
  let intent: Progress["intent"];
  const bad: string[] = [];
  const signed = new Set<string>();
  for (const e of mine) {
    const d = e.data ?? {};
    if (e.orderId) orderId = e.orderId;
    if (Array.isArray(d.reasons) && (e.type === "payment_rejected" || (e.type === "mandate_check" && d.decision === "deny"))) bad.push(...d.reasons.map(String));
    if (Array.isArray(d.issues) && e.type === "mandate_check") bad.push(...d.issues.map(String));
    if (e.type === "request" && typeof d.total === "string") intent = { amount: amt(d) };
    if (e.type === "counterparty_check" && intent && typeof d.brand === "string" && !intent.shop) intent.shop = d.brand;
    if (e.type === "mandate_check" && intent) {
      intent.expect = d.decision === "allow" ? "pay" : d.decision === "consent" ? "ask" : "refuse";
      if (d.decision !== "allow") intent.why = reasons(d);
      if (typeof d.projected === "string" && d.decision !== "deny") intent.todayAfter = money(d.projected, opts.decimals, "").trim();
    }
    switch (e.type) {
      case "counterparty_check":
        if (e.orderId && typeof d.brand === "string") brand.set(e.orderId, d.brand);
        if (d.ownerKind === "human" || d.ownerKind === "agent") break; // the merchant checking the buyer: not the agent's step
        steps.push(
          d.ok
            ? { text: `Checked ${shop(e)} on Concordium: ${d.ownerKind === "business" ? "a verified business" : "a verified shop"}`, state: "done", chip: d.ownerKind === "business" ? "Agent Registry + business ID" : "Agent Registry" }
            : { text: `${Shop(e)} did not pass the checks: ${reasons(d)}`, state: "bad", chip: "Agent Registry" },
        );
        break;
      case "mandate_check":
        // The intent line above the steps says what the rules mean for this purchase; the step just records the check.
        if (d.decision === "allow") steps.push({ text: "Checked your rules: within them", state: "done", chip: "Signed mandate" });
        else if (d.decision === "consent") steps.push({ text: "Checked your rules: this one needs you", state: "done", chip: "Signed mandate" });
        else steps.push({ text: `Against your rules: ${reasons(d)}`, state: "bad", chip: Array.isArray(d.reasons) && d.reasons.includes("credential_revoked") ? "Stop, recorded on Concordium" : "Signed mandate" });
        break;
      case "consent_result":
        steps.push(
          d.approved
            ? { text: d.verifiedPerson ? "You approved, in your wallet and the ID app" : "You approved in your wallet", state: "done", chip: d.verifiedPerson ? "Verify & Access + ID app" : "Verify & Access", link: link(d.requestAnchorTx) }
            : { text: d.method === "timeout" ? "You did not answer in time, so Moss did not pay" : "You declined", state: "bad" },
        );
        break;
      case "payment_signed":
        if (e.orderId) signed.add(e.orderId);
        steps.push({ text: `Signed the payment: ${amt(d)} to ${shop(e)}`, state: "done", chip: "x402 + order memo" });
        break;
      case "payment_settled":
        steps.push({ text: `Paid ${amt(d)}, confirmed on Concordium`, state: "done", chip: d.held ? "Protocol-level lock" : "Token transfer, fee sponsored", link: link(d.txHash) });
        break;
      case "payment_rejected": {
        // Refused by the agent's own side (its balance, before signing) or by the shop: say which. When the payment
        // was sent and the shop's answer was lost, the money may have moved: say so, and offer no "Try again".
        const rs = Array.isArray(d.reasons) ? d.reasons.map(String) : [];
        if (e.orderId && signed.has(e.orderId) && rs.some(unknownOutcome)) steps.push({ text: `Sent, but ${shop(e)} did not confirm it. It may have been paid: check your orders before trying again.`, state: "bad" });
        else if (d.before === "approval" || String(rs[0]).startsWith("asset_")) steps.push({ text: `Not paid: ${reasons(d)}. No money moved.`, state: "bad" });
        else steps.push({ text: `${shop(e)} refused the payment: ${reasons(d)}. No money moved.`, state: "bad" });
        break;
      }
      case "payment_unknown":
        steps.push({ text: `Sent ${amt(d)}; Concordium has not decided yet. Moss keeps it counted and checks again.`, state: "now" });
        break;
      case "delivery":
        steps.push({ text: d.receiptOk === false ? "Delivered, but the receipt did not check out" : "Delivered, with a signed receipt", state: d.receiptOk === false ? "bad" : "done", chip: "Witnessed receipt log" });
        break;
    }
  }
  if (!run.ended) steps.push(nowStep(mine, opts.waitingForOwner, mine.length ? shop(mine[mine.length - 1]!) : "the shop"));
  const missed = mine.some((e) => e.type === "consent_result" && e.data?.approved === false && e.data?.method === "timeout");
  const fix = !run.ended || run.ok || bad.some(unknownOutcome) || mine.some((e) => e.type === "payment_unknown") ? undefined
    : bad.some((r) => TOPUP.has(r.split(":")[0]!)) ? "topup" : missed ? "missed" : bad.some((r) => RETRY.has(r.split(":")[0]!)) ? "retry" : undefined;
  return { task: run.task, taskId: run.taskId, since: run.since, ended: run.ended, result: run.result, ok: run.ok, steps: steps.slice(-MAX_STEPS), orderId, intent, fix };
}

/** The step in progress, from the last thing written. */
function nowStep(mine: readonly LedgerEntry[], waitingForOwner: boolean, shop: string): ProgressStep {
  if (waitingForOwner) return { text: "Waiting for you: your approval is just below", state: "you" };
  const last = mine[mine.length - 1];
  switch (last?.type) {
    case undefined:
      return { text: "Finding the shop and its prices", state: "now" };
    case "request":
      return { text: `Checking ${shop}'s badge and business identity on Concordium`, state: "now" };
    case "counterparty_check":
      return { text: "Checking your rules", state: "now" };
    case "mandate_check":
    case "consent_requested":
      return last.type === "mandate_check" && last.data?.decision === "allow"
        ? { text: "Signing the payment", state: "now" }
        : last.type === "mandate_check" && last.data?.decision === "deny"
          ? { text: "Stopping: this is against your rules", state: "now" }
          : { text: "Writing your approval request on Concordium, so it can be checked later (about 10 seconds)", state: "now" };
    case "consent_result":
      return { text: last.data?.approved ? "Signing the payment" : "Stopping", state: "now" };
    case "payment_signed":
      return { text: `${shop} is checking the payment, then Concordium confirms it (10 to 30 seconds)`, state: "now" };
    case "payment_settled":
      return { text: "Getting the signed receipt", state: "now" };
    default:
      return { text: "Working on it", state: "now" };
  }
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function reasons(d: Record<string, unknown>): string {
  const r = Array.isArray(d.reasons) ? d.reasons : Array.isArray(d.issues) ? d.issues : [];
  return r.length ? reasonList(r) : "see the details";
}
