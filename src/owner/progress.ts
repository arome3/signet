import type { LedgerEntry } from "../core/ledger.js";
import { money, reasonWords } from "./words.js";

/**
 * What the agent is doing right now, in the owner's words, read from the ledger entries it writes as it goes.
 * The owner page shows it live, so the quiet stretches of a purchase (the approval request being written on
 * chain before the card appears, the payment waiting for finality) say what is happening instead of nothing.
 */
export interface ProgressStep {
  text: string;
  /** done: happened; now: in progress; bad: refused or declined; you: waiting for the owner. */
  state: "done" | "now" | "bad" | "you";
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
}

const MAX_STEPS = 8;

export function progressOf(
  run: { task: string; since: string; ended?: string; result?: string; ok?: boolean },
  entries: readonly LedgerEntry[],
  opts: { decimals: number; waitingForOwner: boolean },
): Progress {
  const since = Date.parse(run.since);
  const mine = entries.filter((e) => Date.parse(e.ts) >= since - 1000).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
  const brand = new Map<string, string>();
  const steps: ProgressStep[] = [];
  const amt = (d: Record<string, unknown>) => (typeof d.amount === "string" || typeof d.total === "string" ? money(String(d.amount ?? d.total), opts.decimals, String(d.asset ?? "")) : "");
  const shop = (e: LedgerEntry) => (e.orderId && brand.get(e.orderId)) || "the shop";
  let orderId: string | undefined;
  for (const e of mine) {
    const d = e.data ?? {};
    if (e.orderId) orderId = e.orderId;
    switch (e.type) {
      case "counterparty_check":
        if (e.orderId && typeof d.brand === "string") brand.set(e.orderId, d.brand);
        if (d.ownerKind === "human" || d.ownerKind === "agent") break; // the merchant checking the buyer: not the agent's step
        steps.push(d.ok ? { text: `Checked ${shop(e)} on Concordium: a verified business`, state: "done" } : { text: `${shop(e)} did not pass the checks: ${reasons(d)}`, state: "bad" });
        break;
      case "mandate_check":
        if (d.decision === "allow") steps.push({ text: "Within your rules", state: "done" });
        else if (d.decision === "consent") steps.push({ text: `Outside your rules (${reasons(d)}), so it needs you`, state: "done" });
        else steps.push({ text: `Against your rules: ${reasons(d)}`, state: "bad" });
        break;
      case "consent_result":
        steps.push(d.approved ? { text: d.verifiedPerson ? "You approved, in your wallet and the ID app" : "You approved in your wallet", state: "done" } : { text: "You declined", state: "bad" });
        break;
      case "payment_signed":
        steps.push({ text: `Signed the payment: ${amt(d)} to ${shop(e)}`, state: "done" });
        break;
      case "payment_settled":
        steps.push({ text: `Paid ${amt(d)}, confirmed on Concordium`, state: "done" });
        break;
      case "payment_rejected":
        // Refused by the agent's own side (its balance, before signing) or by the shop: say which.
        steps.push({ text: d.before === "approval" || (Array.isArray(d.reasons) && String(d.reasons[0]).startsWith("asset_")) ? `Not paid: ${reasons(d)}. No money moved.` : `${shop(e)} refused the payment: ${reasons(d)}. No money moved.`, state: "bad" });
        break;
      case "delivery":
        steps.push({ text: d.receiptOk === false ? "Delivered, but the receipt did not check out" : "Delivered, with a signed receipt", state: d.receiptOk === false ? "bad" : "done" });
        break;
    }
  }
  if (!run.ended) steps.push(nowStep(mine, opts.waitingForOwner, mine.length ? shop(mine[mine.length - 1]!) : "the shop"));
  return { task: run.task, since: run.since, ended: run.ended, result: run.result, ok: run.ok, steps: steps.slice(-MAX_STEPS), orderId };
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

function reasons(d: Record<string, unknown>): string {
  const r = Array.isArray(d.reasons) ? d.reasons : Array.isArray(d.issues) ? d.issues : [];
  return r.length ? r.map((x) => reasonWords(String(x))).join(", ") : "see the details";
}
