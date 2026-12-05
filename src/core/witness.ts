import { createHash } from "node:crypto";
import type { AnchorSink } from "./anchor.js";
import type { AuditLedger } from "./ledger.js";
import {
  checkpointBody,
  consistencyProof,
  cosignLine,
  leafHash,
  parseCheckpointBody,
  parseNote,
  signNoteLine,
  treeHash,
  verifyConsistency,
  verifyCosignature,
  verifyLogSignature,
  vkey,
  SIG_COSIGNATURE_V1,
  SIG_ED25519,
  type Checkpoint,
} from "./tlog.js";
import { holderPublicKey } from "./credential.js";

/**
 * A C2SP witness (c2sp.org/tlog-witness): it cosigns a log's checkpoint only if the new tree extends the
 * last one it cosigned for that log (consistency proof), so a log cannot show two parties two histories
 * without one of them holding a cosigned checkpoint that the other's contradicts. State per origin lives
 * in `store` (memory here; a Durable Object when deployed as a Cloudflare Worker).
 */
export interface WitnessStore {
  get(origin: string): Promise<{ size: number; root: string } | undefined>;
  put(origin: string, v: { size: number; root: string }): Promise<void>;
}

/** WITNESS_LOGS: "origin=vkey,origin=vkey" (a vkey contains "+" but never "=" before its key part). */
export function parseWitnessLogs(s: string | undefined): Map<string, string> {
  const logs = new Map<string, string>();
  for (const x of (s ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    const at = x.indexOf("=");
    if (at <= 0 || at === x.length - 1) throw new Error(`WITNESS_LOGS entry is not origin=vkey: ${x}`);
    logs.set(x.slice(0, at), x.slice(at + 1));
  }
  return logs;
}

export function memoryWitnessStore(): WitnessStore {
  const m = new Map<string, { size: number; root: string }>();
  return { get: async (o) => m.get(o), put: async (o, v) => void m.set(o, v) };
}

export interface WitnessResponse {
  status: number;
  body: string;
  contentType?: string;
}

export class Witness {
  readonly vkey: string;
  constructor(
    readonly name: string,
    private readonly seedHex: string,
    /** origin -> the log's verifier key; only these logs are witnessed. */
    private readonly logs: Map<string, string>,
    private readonly store: WitnessStore = memoryWitnessStore(),
    private readonly clock: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.vkey = vkey(name, SIG_COSIGNATURE_V1, holderPublicKey(seedHex));
  }

  /** POST <prefix>/add-checkpoint: "old <size>\n", consistency proof lines, "\n", the signed checkpoint. */
  async addCheckpoint(body: string): Promise<WitnessResponse> {
    const bad = (status: number, msg: string): WitnessResponse => ({ status, body: msg + "\n" });
    if (body.length > 64 * 1024) return bad(400, "too large");
    const m = /^old (\d+)\n((?:[A-Za-z0-9+/=]+\n){0,63})\n([\s\S]+)$/.exec(body);
    if (!m) return bad(400, "malformed request");
    const old = Number(m[1]);
    const proof = m[2] ? m[2].trimEnd().split("\n").map((l) => Buffer.from(l, "base64")) : [];
    let cp: Checkpoint;
    let note;
    try {
      note = parseNote(m[3]);
      cp = parseCheckpointBody(note.text);
    } catch {
      return bad(400, "malformed checkpoint");
    }
    const logKey = this.logs.get(cp.origin);
    if (!logKey) return bad(404, "unknown log");
    if (!verifyLogSignature(note, logKey)) return bad(403, "bad log signature");
    if (old > cp.size) return bad(400, "old size larger than checkpoint size");
    const stored = (await this.store.get(cp.origin)) ?? { size: 0, root: "" };
    if (old !== stored.size) return { status: 409, body: `${stored.size}\n`, contentType: "text/x.tlog.size" };
    if (old === 0 ? proof.length !== 0 : !verifyConsistency(old, cp.size, Buffer.from(stored.root, "base64"), cp.root, proof)) return bad(422, "consistency proof failed");
    await this.store.put(cp.origin, { size: cp.size, root: cp.root.toString("base64") });
    return { status: 200, body: cosignLine(cp, this.name, this.seedHex, this.clock()), contentType: "text/plain; charset=utf-8" };
  }
}

/**
 * The log owner's side: checkpoints over an AuditLedger (leaves = entry hashes, RFC 9162), signed with the
 * log key, sent to the witness with a consistency proof from the witness's last size, and the cosigned
 * checkpoint's hash anchored on chain.
 */
export class LogPublisher {
  readonly vkey: string;
  private witnessedSize = 0;
  latest?: { note: string; checkpoint: Checkpoint; witnessed: boolean; anchorTx?: string };

  constructor(
    readonly origin: string,
    private readonly seedHex: string,
    private readonly ledger: AuditLedger,
  ) {
    this.vkey = vkey(origin, SIG_ED25519, holderPublicKey(seedHex));
  }

  leaves(size?: number): Buffer[] {
    const all = this.ledger.all.map((e) => leafHash(Buffer.from(e.hash, "hex")));
    return size === undefined ? all : all.slice(0, size);
  }

  checkpoint(): { checkpoint: Checkpoint; note: string } {
    const leaves = this.leaves();
    const checkpoint = { origin: this.origin, size: leaves.length, root: treeHash(leaves) };
    const text = checkpointBody(checkpoint);
    return { checkpoint, note: `${text}\n${signNoteLine(text, this.origin, this.seedHex)}` };
  }

  consistency(from: number, to: number): Buffer[] {
    return consistencyProof(this.leaves(to), from);
  }

  /**
   * Signs a checkpoint, asks the witness to cosign it, and anchors the cosigned note. If the witness is
   * unreachable or refuses, the checkpoint is kept unwitnessed (payments go on; the trust card says so).
   */
  async publish(witness: ((body: string) => Promise<WitnessResponse>) | undefined, anchor?: AnchorSink): Promise<NonNullable<LogPublisher["latest"]>> {
    const { checkpoint, note } = this.checkpoint();
    let cosigned = note;
    let witnessed = false;
    if (witness) {
      const send = (old: number) => witness(`old ${old}\n${this.consistency(old, checkpoint.size).map((p) => p.toString("base64") + "\n").join("")}\n${note}`);
      try {
        let r = await send(this.witnessedSize);
        if (r.status === 409) {
          this.witnessedSize = Number(r.body.trim());
          r = await send(this.witnessedSize);
        }
        if (r.status === 200) {
          cosigned = note + r.body;
          witnessed = true;
          this.witnessedSize = checkpoint.size;
        }
      } catch {
        /* unwitnessed */
      }
    }
    let anchorTx: string | undefined;
    if (anchor) anchorTx = (await anchor.register(createHash("sha256").update(cosigned).digest())).txHash;
    this.latest = { note: cosigned, checkpoint, witnessed, anchorTx };
    return this.latest;
  }
}

export interface LogView {
  size: number;
  root: string;
}

/**
 * Buyer side: checks a merchant's latest checkpoint against the last one this buyer saw from it. Requires
 * a cosignature by a pinned witness (when `requireWitness`), and a consistency proof from the earlier
 * checkpoint: a tree that shrank or whose proof fails is a split view.
 */
export function checkLogView(
  noteText: string,
  previous: LogView | undefined,
  proofLines: string[],
  opts: { witnessVkeys: string[]; requireWitness?: boolean },
): { issues: string[]; view?: LogView } {
  try {
    const note = parseNote(noteText);
    const cp = parseCheckpointBody(note.text);
    const witnessed = opts.witnessVkeys.some((k) => verifyCosignature(note, k) !== undefined);
    const issues: string[] = [];
    if (!witnessed && opts.requireWitness) issues.push("log_unwitnessed");
    if (previous) {
      const proof = proofLines.map((l) => Buffer.from(l, "base64"));
      if (cp.size < previous.size || !verifyConsistency(previous.size, cp.size, Buffer.from(previous.root, "base64"), cp.root, proof)) issues.push("log_split_view");
    }
    return { issues, view: { size: cp.size, root: cp.root.toString("base64") } };
  } catch {
    return { issues: ["log_checkpoint_malformed"] };
  }
}
