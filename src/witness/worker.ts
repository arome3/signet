/**
 * The hosted C2SP witness (c2sp.org/tlog-witness): a Cloudflare Worker at https://witness.arnen.ai, with one
 * Durable Object holding the last cosigned size and root per log. Deploy: `npm run witness:deploy`.
 *
 * It runs apart from the merchant on purpose: the witness key is a Worker secret (WITNESS_KEY, a 32-byte
 * Ed25519 seed in hex), so the merchant's server never holds it and cannot cosign its own checkpoints.
 * Only the logs in WITNESS_LOGS ("origin=vkey") are witnessed. GET / shows the witness's name and vkey.
 *
 * One object serves every request, so reading a log's last size and storing the new one cannot interleave
 * with another request (a Durable Object runs one request's storage steps at a time).
 */
import { parseWitnessLogs, Witness, type WitnessStore } from "../core/witness.js";

/** The few Durable Object types used here, so the main typecheck needs no Workers type package. */
interface ObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
export interface ObjectState {
  storage: ObjectStorage;
}
interface ObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}
export interface Env {
  WITNESS: ObjectNamespace;
  WITNESS_NAME?: string;
  WITNESS_KEY?: string;
  WITNESS_LOGS?: string;
}

const MAX_BODY = 64 * 1024;
const text = (body: string, status = 200, contentType = "text/plain; charset=utf-8") =>
  new Response(body, { status, headers: { "content-type": contentType, "cache-control": "no-store" } });

export async function handleWitness(req: Request, witness: Witness): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === "/" && (req.method === "GET" || req.method === "HEAD")) return text(`${witness.name}\n${witness.vkey}\n`);
  if (path !== "/add-checkpoint") return text("not found\n", 404);
  if (req.method !== "POST") return new Response("POST only\n", { status: 405, headers: { allow: "POST" } });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return text("too large\n", 413);
  const r = await witness.addCheckpoint(await req.text());
  return text(r.body, r.status, r.contentType ?? "text/plain; charset=utf-8");
}

export class WitnessObject {
  private readonly witness?: Witness;
  private readonly problem?: string;

  constructor(state: ObjectState, env: Env) {
    // Fail closed: without a name, key and at least one log there is nothing to cosign with or for.
    try {
      if (!env.WITNESS_NAME || !/^[0-9a-f]{64}$/.test(env.WITNESS_KEY ?? "")) throw new Error("WITNESS_NAME or WITNESS_KEY missing");
      const logs = parseWitnessLogs(env.WITNESS_LOGS);
      if (logs.size === 0) throw new Error("WITNESS_LOGS is empty");
      const store: WitnessStore = {
        get: (origin) => state.storage.get(`log:${origin}`),
        put: (origin, v) => state.storage.put(`log:${origin}`, v),
      };
      this.witness = new Witness(env.WITNESS_NAME, env.WITNESS_KEY!, logs, store);
    } catch (e) {
      this.problem = (e as Error).message;
    }
  }

  fetch(req: Request): Promise<Response> | Response {
    if (!this.witness) return text(`witness not configured: ${this.problem}\n`, 503);
    return handleWitness(req, this.witness);
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return env.WITNESS.get(env.WITNESS.idFromName("witness")).fetch(req);
  },
};
