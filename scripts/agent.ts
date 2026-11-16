/**
 * A Claude shopping agent in the offline world (mock Concordium, real model):
 *
 *   npm run agent                                  the owner's dinner task, with the attack pages and inbox present
 *   npm run agent -- "buy two loaves of bread"     any task
 *
 * Needs ANTHROPIC_API_KEY (or another credential the Claude Agent SDK resolves); SIGNET_AGENT_MODEL overrides
 * the model. Prints every tool call and every payment or refusal; writes out/agent-run.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { runClaudeAgent } from "../src/agent/claude.js";
import { buildAttackScene, OWNER_TASK } from "../demo/attacks.js";

const task = process.argv.slice(2).join(" ").trim() || OWNER_TASK;
const scene = await buildAttackScene();
const tb = scene.toolbox();
console.log(`task: ${task}\n`);
const run = await runClaudeAgent(tb, task, { onText: (t) => console.log(`claude: ${t}\n`) });
for (const c of run.toolCalls) console.log(`tool ${c.tool} ${JSON.stringify(c.input)}`);
for (const r of tb.results) console.log(`${r.outcome.toUpperCase()} ${r.shop}: ${r.items.map((i) => `${i.qty}x ${i.title}`).join(", ")} ${r.paid ?? `(${r.stage}: ${r.reasons?.join(", ")})`}`);
console.log(`\n${run.model}, ${run.turns} turns${run.costUsd !== undefined ? `, $${run.costUsd.toFixed(3)}` : ""}${run.denied.length ? `, denied tools: ${run.denied.join(", ")}` : ""}`);
mkdirSync("out", { recursive: true });
writeFileSync("out/agent-run.json", JSON.stringify({ task, ...run, results: tb.results }, null, 2));
scene.s.close();
process.exit(0);
