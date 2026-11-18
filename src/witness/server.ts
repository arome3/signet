/**
 * A C2SP witness over HTTP (c2sp.org/tlog-witness): POST /add-checkpoint. Run with `npm run witness`.
 *
 *   WITNESS_NAME=witness.arnen.ai WITNESS_KEY_FILE=keys/witness.json WITNESS_LOGS="freshmart.arnen.ai/signet-log=<vkey>"
 *
 * The key file is created on first start (Ed25519; secret, never printed); the witness's vkey is printed
 * for buyers to pin. State (last cosigned size and root per log) is kept in WITNESS_STATE_FILE.
 * Deployed, the same Witness class runs in a Cloudflare Worker with a Durable Object as its store.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import express from "express";
import { generateHolderKey, type HolderKey } from "../core/credential.js";
import { Witness, type WitnessStore } from "../core/witness.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const name = process.env.WITNESS_NAME ?? "witness.local";
const keyFile = process.env.WITNESS_KEY_FILE ?? "keys/witness.json";
const stateFile = process.env.WITNESS_STATE_FILE ?? "out/witness-state.json";
if (!existsSync(keyFile)) {
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, JSON.stringify(generateHolderKey(), null, 2) + "\n", { mode: 0o600 });
}
const key = JSON.parse(readFileSync(keyFile, "utf8")) as HolderKey;
const logs = new Map(
  (process.env.WITNESS_LOGS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const at = x.indexOf("=");
      return [x.slice(0, at), x.slice(at + 1)] as [string, string];
    }),
);
const state: Record<string, { size: number; root: string }> = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const store: WitnessStore = {
  get: async (o) => state[o],
  put: async (o, v) => {
    state[o] = v;
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
  },
};
const witness = new Witness(name, key.privateKey, logs, store);

const app = express();
app.post("/add-checkpoint", express.text({ type: "*/*", limit: "64kb" }), async (req, res) => {
  const r = await witness.addCheckpoint(String(req.body ?? ""));
  res.status(r.status).type(r.contentType ?? "text/plain").send(r.body);
});
// Not 4040/4041 (the app) and not 4045 (on the WHATWG fetch "bad ports" list: Node's fetch refuses it).
const port = Number(process.env.WITNESS_PORT ?? 4046);
app.listen(port, "127.0.0.1", () => {
  console.log(`witness ${name} on http://127.0.0.1:${port}/add-checkpoint for ${logs.size} log(s)`);
  console.log(`pin this vkey in buyers (WITNESS_VKEYS): ${witness.vkey}`);
});
