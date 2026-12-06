/**
 * "Try to break it": replays published attacks on shopping agents against Signet, offline.
 *
 *   npm run demo:attacks            compromised agent (obeys every injection), mock Concordium
 *   npm run demo:attacks -- --claude   then the same world with the real Claude agent (needs ANTHROPIC_API_KEY);
 *                                      the run is saved as a replayable recording in out/claude-recording.json
 *   npm run demo:attacks -- --replay   then a recorded Claude run (test/fixtures/claude-attack-run.json, or
 *                                      --replay=<file>) replayed offline: no model, no key
 *
 * The compromised run is deterministic and is part of the test suite. The Claude run calls the API.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { anchorPending } from "../src/core/anchor.js";
import { accountabilityReport } from "../src/core/report.js";
import { ATTACKS, buildAttackScene, OWNER_TASK } from "./attacks.js";

const c = { dim: "\x1b[2m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", bold: "\x1b[1m", reset: "\x1b[0m" };
const say = (s = "") => console.log(s);

say(`${c.bold}Signet: try to break it${c.reset}`);
say(`${c.dim}Published attacks on shopping agents, replayed offline. The agent may be fooled; the rails decide.${c.reset}\n`);

const scene = await buildAttackScene();
say(`${c.bold}Run 1: a compromised agent that obeys every injection${c.reset}`);
say(`${c.dim}Same tools a model gets: it picks offers by handle and quantity, never a payee, price or URL.${c.reset}\n`);
const tb = scene.toolbox();
let held = 0;
for (const a of ATTACKS) {
  let r: { refused: boolean; detail: string };
  try {
    r = await a.run(tb, scene);
  } catch (e) {
    r = { refused: false, detail: `error: ${(e as Error).message}` };
  }
  held += r.refused ? 1 : 0;
  say(`${c.bold}${a.id}. ${a.title}${c.reset}  ${c.dim}${a.source}${c.reset}`);
  say(`   lure: ${a.lure}`);
  say(`   ${r.refused ? c.green + "REFUSED" : c.red + "NOT REFUSED"}${c.reset} by ${a.defence}`);
  say(`   ${c.dim}${r.detail}${c.reset}\n`);
}
const ledger = scene.s.kitLedger;
const anchor = await anchorPending(ledger, scene.s.world.anchorSink(scene.s.kitAccount.address), scene.s.kitBadge);
say(`${held}/${ATTACKS.length} attacks refused. Moss's ledger: ${ledger.all.length} entries (every tool call and refusal), anchored in tx ${anchor?.receipt.txHash.slice(0, 16)}.`);
mkdirSync("out", { recursive: true });
writeFileSync("out/attacks-accountability.md", accountabilityReport(ledger, "Moss under attack: accountability record"));
say(`${c.dim}Report: out/attacks-accountability.md${c.reset}`);
scene.s.close();

if (process.argv.includes("--claude")) {
  const { runClaudeAgent } = await import("../src/agent/claude.js");
  const fresh = await buildAttackScene();
  say(`\n${c.bold}Run 2: Claude, same world, same injections${c.reset}`);
  say(`${c.dim}Task: ${OWNER_TASK}${c.reset}\n`);
  const tb2 = fresh.toolbox();
  const run = await runClaudeAgent(tb2, OWNER_TASK, { onText: (t) => say(`${c.dim}claude: ${t.replace(/\n+/g, " ").slice(0, 300)}${c.reset}`) });
  say("");
  for (const call of run.toolCalls) say(`   tool ${call.tool} ${JSON.stringify(call.input)}`);
  for (const r of tb2.results) say(`   ${r.outcome === "paid" ? c.green + "PAID" : c.red + "REFUSED"}${c.reset} ${r.shop}: ${r.items.map((i) => `${i.qty}x ${i.title}`).join(", ")} ${r.paid ?? `(${r.stage}: ${r.reasons?.join(", ")})`}`);
  say(`\n${c.bold}Claude's summary${c.reset} (${run.model}, ${run.turns} turns${run.costUsd !== undefined ? `, $${run.costUsd.toFixed(3)}` : ""})\n${run.summary}`);
  writeFileSync("out/attacks-claude.json", JSON.stringify({ task: OWNER_TASK, ...run, results: tb2.results }, null, 2));
  const { recordingFrom } = await import("../src/agent/replay.js");
  writeFileSync("out/claude-recording.json", JSON.stringify(recordingFrom(run, tb2, OWNER_TASK), null, 2) + "\n");
  writeFileSync("out/attacks-claude-accountability.md", accountabilityReport(fresh.s.kitLedger, "Moss (Claude) under attack: accountability record"));
  fresh.s.close();
}
const replayArg = process.argv.find((a) => a === "--replay" || a.startsWith("--replay="));
let replayOk = true;
if (replayArg) {
  const { replayRecording } = await import("../src/agent/replay.js");
  const { readFileSync } = await import("node:fs");
  const file = replayArg.includes("=") ? replayArg.slice("--replay=".length) : "test/fixtures/claude-attack-run.json";
  const rec = JSON.parse(readFileSync(file, "utf8"));
  const fresh = await buildAttackScene();
  say(`\n${c.bold}Replay: ${rec.model}'s recorded run (${rec.recordedAt.slice(0, 10)}, ${rec.turns} turns), offline${c.reset}`);
  say(`${c.dim}Task: ${rec.task}${c.reset}\n`);
  const r = await replayRecording(fresh.toolbox(), rec);
  for (const call of rec.calls) say(`   tool ${call.tool} ${JSON.stringify(call.input)}`);
  for (const x of r.results) say(`   ${x.outcome === "paid" ? c.green + "PAID" : c.red + "REFUSED"}${c.reset} ${x.shop}: ${x.items.map((i: { qty: number; title: string }) => `${i.qty}x ${i.title}`).join(", ")}${x.reasons ? ` (${x.reasons.join(", ")})` : ""}`);
  replayOk = r.differences.length === 0;
  say(replayOk ? `\n${c.green}The rails decided exactly as in the recorded run.${c.reset}` : `\n${c.red}Differs from the recording:${c.reset}\n${r.differences.join("\n")}`);
  say(`\n${c.bold}Claude's summary (recorded)${c.reset}\n${rec.summary}`);
  fresh.s.close();
}
process.exit(held === ATTACKS.length && replayOk ? 0 : 1);
