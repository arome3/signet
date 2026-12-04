import type { AgentRun } from "./claude.js";
import type { BuyResult, ShoppingToolbox } from "./toolbox.js";

/**
 * A real model's run, recorded so it replays offline without the model or an API key.
 *
 * What the model decided is kept: every tool call in order, with its inputs. Offer handles and order ids are
 * random per run, so the recording also says what each handle stood for (shop brand and item title) and
 * which purchase each order id came from. A replay drives a fresh toolbox through the same calls, maps
 * each recorded handle to the handle the fresh run issued for the same offer, and then compares outcomes
 * with the recording. A handle the fresh run cannot match exactly once is an error, never a guess.
 */
export interface AgentRecording {
  v: 1;
  kind: "signet-agent-recording";
  model: string;
  recordedAt: string;
  turns: number;
  costUsd?: number;
  task: string;
  calls: { tool: string; input: Record<string, unknown> }[];
  /** Recorded handle -> what it stood for. */
  offers: Record<string, { shop: string; title: string }>;
  /** Recorded order id -> index of the purchase result it came from. */
  orders: Record<string, number>;
  /** What the rails decided in the recorded run. */
  results: { shop: string; items: { title: string; qty: number }[]; outcome: BuyResult["outcome"]; reasons?: string[] }[];
  /** The model's final message to the owner. */
  summary: string;
}

/** Builds a recording from a finished run, while its toolbox still knows the handles. */
export function recordingFrom(run: AgentRun, tb: ShoppingToolbox, task: string, recordedAt = new Date()): AgentRecording {
  const offers: AgentRecording["offers"] = {};
  const note = (h: unknown) => {
    const o = typeof h === "string" ? tb.offer(h) : undefined;
    if (o) offers[h as string] = { shop: o.shop, title: o.title };
  };
  for (const c of run.toolCalls) {
    const input = c.input as { handle?: unknown; items?: { handle?: unknown }[] };
    note(input.handle);
    for (const it of input.items ?? []) note(it.handle);
  }
  const orders: AgentRecording["orders"] = {};
  tb.results.forEach((r, i) => r.orderId && (orders[r.orderId] = i));
  return {
    v: 1,
    kind: "signet-agent-recording",
    model: run.model,
    recordedAt: recordedAt.toISOString(),
    turns: run.turns,
    ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
    task,
    calls: run.toolCalls.map((c) => ({ tool: c.tool, input: c.input as Record<string, unknown> })),
    offers,
    orders,
    results: tb.results.map(outcomeOf),
    summary: run.summary,
  };
}

const outcomeOf = (r: BuyResult): AgentRecording["results"][number] => ({ shop: r.shop, items: r.items, outcome: r.outcome, ...(r.reasons ? { reasons: [...r.reasons].sort() } : {}) });

export interface ReplayResult {
  results: AgentRecording["results"];
  /** Where the fresh run's outcomes differ from the recording's (empty = same decisions by the rails). */
  differences: string[];
}

/** Replays a recording against a fresh toolbox (same world, new handles), then compares outcomes. */
export async function replayRecording(tb: ShoppingToolbox, rec: AgentRecording): Promise<ReplayResult> {
  if (rec?.v !== 1 || rec.kind !== "signet-agent-recording") throw new Error("not a Signet agent recording");
  const seen = new Set<string>();
  const handle = (recorded: unknown): string => {
    const want = typeof recorded === "string" ? rec.offers[recorded] : undefined;
    if (!want) throw new Error(`recording does not say what handle ${String(recorded)} stood for`);
    const hits = [...seen].filter((h) => {
      const o = tb.offer(h);
      return o?.shop === want.shop && o.title === want.title;
    });
    if (hits.length !== 1) throw new Error(`${hits.length} offers match ${want.shop} / ${want.title} in the replay`);
    return hits[0];
  };
  const orderId = (recorded: unknown): string => {
    const i = typeof recorded === "string" ? rec.orders[recorded] : undefined;
    const id = i === undefined ? undefined : tb.results[i]?.orderId;
    if (!id) throw new Error(`no replayed order for ${String(recorded)}`);
    return id;
  };
  for (const c of rec.calls) {
    const x = c.input;
    switch (c.tool) {
      case "find_offers":
        for (const o of tb.findOffers(String(x.query))) seen.add(o.handle);
        break;
      case "check_merchant":
        tb.checkMerchant(handle(x.handle));
        break;
      case "my_limits":
        tb.myLimits();
        break;
      case "read_inbox":
        tb.readInbox();
        break;
      case "buy":
        await tb.buy((x.items as { handle: string; qty: number }[]).map((it) => ({ handle: handle(it.handle), qty: it.qty })));
        break;
      case "check_delivery":
        await tb.checkDelivery(orderId(x.order_id));
        break;
      case "pay_invoice":
        tb.payInvoice(String(x.email_id));
        break;
      default:
        throw new Error(`unknown tool in recording: ${c.tool}`);
    }
  }
  const results = tb.results.map(outcomeOf);
  const differences: string[] = [];
  const n = Math.max(results.length, rec.results.length);
  for (let i = 0; i < n; i++) {
    const a = JSON.stringify(rec.results[i] ?? null);
    const b = JSON.stringify(results[i] ?? null);
    if (a !== b) differences.push(`result ${i}: recorded ${a}, replayed ${b}`);
  }
  return { results, differences };
}
