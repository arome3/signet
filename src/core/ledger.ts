import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { canonicalJson, hashOf, randomHex, type MerkleStep, merkleProof, merkleRoot, sha256Hex } from "./canonical.js";

/**
 * Hash-chained, append-only accountability log.
 *
 * Each entry stores only public, non-personal facts (badges, amounts, decisions, hashes).
 * Anything sensitive (full order, presentation, consent text) is kept by the operator in a separate
 * private file and referenced here only by a salted commitment `dataHash` = H(nonce, record), mirroring
 * Concordium's Verify & Access audit-record pattern (private record + public hash anchor). Erasing the
 * record and its nonce (`forget`) satisfies the right to erasure without breaking the chain or anchors.
 *
 * Batches of entries are committed on-chain via a Merkle root (see anchor.ts), which gives
 * the EU AI Act Art. 12 properties: automatic, tamper-evident, time-stamped event records
 * that trace back to an accountable owner.
 */
export type EntryType =
  | "mandate_published"
  | "request"
  | "counterparty_check"
  | "mandate_check"
  | "consent_requested"
  | "consent_result"
  | "payment_signed"
  | "payment_verified"
  | "payment_settled"
  | "payment_rejected"
  | "delivery"
  | "anchor"
  /** A tool call by the agent's model (shopping assistant), including requests Signet refused outright. */
  | "agent_action"
  /** Clearing after payment: delivery, complaint, refund, ruling. */
  | "clearing"
  /** A delegation to a sub-agent, anchored on chain by this agent's own account (its slice is reserved). */
  | "delegation"
  /** A negotiation round: the counter offered and the answer (core/negotiation.ts). */
  | "negotiation"
  /** A payment submitted whose outcome the chain had not decided yet (core/settlement.ts): its hash, so it is counted. */
  | "payment_unknown";

export interface LedgerEntry {
  seq: number;
  ts: string;
  type: EntryType;
  /** Badge of the agent whose action this is. */
  actor: string;
  /** Correlates all entries of one purchase. */
  orderId?: string;
  /** Public summary (no PII). */
  data: Record<string, unknown>;
  /**
   * Commitment to the private record held off-chain, if any: hash of (random nonce, record). The nonce makes
   * the public hash unguessable from the record, and erasing nonce + record (`forget`) leaves a hash that
   * can no longer be linked to anyone, while the chain and its anchors stay valid.
   */
  dataHash?: string;
  prevHash: string;
  hash: string;
}

const GENESIS = sha256Hex("signet:genesis:v1");

/** The public commitment to a private record: hash of the canonical form of { nonce, record }. */
export function privateCommitment(nonce: string, record: unknown): string {
  return hashOf({ nonce, record });
}

/** A private record and its nonce, kept off-chain by the operator next to (not inside) the log. */
export interface PrivateRecord {
  seq: number;
  nonce: string;
  record: unknown;
}

/** Recomputes one entry's hash from its own fields (the chain link is checked by AuditLedger.verify). */
export function entryHashValid(e: LedgerEntry): boolean {
  try {
    const { hash, ...base } = e;
    return typeof hash === "string" && hashOf(base) === hash;
  } catch {
    return false;
  }
}

/** Where an entry was committed on-chain, and the path from it to the anchored root. */
export interface InclusionProof {
  anchor: { txHash: string; network: string; from: number; to: number; root: string };
  path: MerkleStep[];
}

export class AuditLedger {
  private entries: LedgerEntry[] = [];

  private privates = new Map<number, PrivateRecord>();
  /** Private records live in their own file (default: `<log>.private.jsonl`), never in the public log. */
  private readonly privateFile?: string;

  constructor(private readonly file?: string, privateFile?: string) {
    this.privateFile = privateFile ?? (file ? file.replace(/(\.jsonl)?$/, ".private.jsonl") : undefined);
    if (file && existsSync(file)) {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      this.entries = lines.map((l) => JSON.parse(l) as LedgerEntry);
    }
    if (this.privateFile && existsSync(this.privateFile)) {
      for (const l of readFileSync(this.privateFile, "utf8").split("\n").filter(Boolean)) {
        const p = JSON.parse(l) as PrivateRecord;
        this.privates.set(p.seq, p);
      }
    }
  }

  /** The private record behind entry `seq` and its nonce, unless it was never kept or has been erased. */
  privateRecord(seq: number): PrivateRecord | undefined {
    return this.privates.get(seq);
  }

  /** True when (nonce, record) is what entry `seq` committed to: how the operator discloses a record lawfully. */
  provePrivate(seq: number, nonce: string, record: unknown): boolean {
    const e = this.entries[seq];
    return !!e?.dataHash && privateCommitment(nonce, record) === e.dataHash;
  }

  /** Right to erasure: delete the record and its nonce. The public log and its anchors are not touched. */
  forget(seq: number): boolean {
    if (!this.privates.delete(seq)) return false;
    if (this.privateFile) writeFileSync(this.privateFile, [...this.privates.values()].map((p) => JSON.stringify(p) + "\n").join(""));
    return true;
  }

  get all(): readonly LedgerEntry[] {
    return this.entries;
  }

  get head(): string {
    return this.entries.at(-1)?.hash ?? GENESIS;
  }

  append(e: { type: EntryType; actor: string; orderId?: string; data?: Record<string, unknown>; privateRecord?: unknown }): LedgerEntry {
    const nonce = e.privateRecord === undefined ? undefined : randomHex(32);
    // Canonical form, like `data`, so the record that is proven later is exactly the one committed to.
    const record = e.privateRecord === undefined ? undefined : (JSON.parse(canonicalJson(e.privateRecord)) as unknown);
    const base = {
      seq: this.entries.length,
      ts: new Date().toISOString(),
      type: e.type,
      actor: e.actor,
      orderId: e.orderId,
      // Kept in the canonical form it is hashed in (bigints as decimal strings), so the entry in memory, on
      // disk and after a reload is the same value; plain JSON.stringify would throw on a bigint.
      data: JSON.parse(canonicalJson(e.data ?? {})) as Record<string, unknown>,
      dataHash: nonce === undefined ? undefined : privateCommitment(nonce, record),
      prevHash: this.head,
    };
    const entry: LedgerEntry = { ...base, hash: hashOf(base) };
    this.entries.push(entry);
    if (this.file) appendFileSync(this.file, JSON.stringify(entry) + "\n");
    if (nonce !== undefined) {
      const p: PrivateRecord = { seq: entry.seq, nonce, record };
      this.privates.set(entry.seq, p);
      if (this.privateFile) appendFileSync(this.privateFile, JSON.stringify(p) + "\n");
    }
    return entry;
  }

  /** Re-derives every hash and link. Returns the first broken sequence number, or -1. */
  verify(): { ok: boolean; brokenAt: number } {
    let prev = GENESIS;
    for (const e of this.entries) {
      const { hash, ...base } = e;
      if (e.prevHash !== prev || hashOf(base) !== hash) return { ok: false, brokenAt: e.seq };
      prev = hash;
    }
    return { ok: true, brokenAt: -1 };
  }

  /** Merkle root over entry hashes in [from, to). */
  rootOf(from: number, to: number): string {
    return merkleRoot(this.entries.slice(from, to).map((e) => e.hash));
  }

  /**
   * Index of the first entry not yet committed on-chain. The `anchor` entry itself is not
   * re-anchored on its own; the next batch's first entry links to it through prevHash.
   */
  unanchoredFrom(): number {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i].type === "anchor") return i + 1;
    }
    return 0;
  }

  /** Inclusion proof for entry `seq`, once a later anchor entry covers it; undefined before that. */
  inclusionProof(seq: number): InclusionProof | undefined {
    const a = this.entries.find((e) => e.type === "anchor" && Number(e.data.from) <= seq && seq < Number(e.data.to));
    if (!a) return undefined;
    const from = Number(a.data.from);
    const to = Number(a.data.to);
    const path = merkleProof(this.entries.slice(from, to).map((e) => e.hash), seq - from);
    return { anchor: { txHash: String(a.data.txHash), network: String(a.data.network), from, to, root: String(a.data.root) }, path };
  }

  byOrder(orderId: string): LedgerEntry[] {
    return this.entries.filter((e) => e.orderId === orderId);
  }

  /** Buyer side: what `actor` has paid out today in `asset`. */
  spentToday(actor: string, asset: string, now = new Date()): bigint {
    const day = now.toISOString().slice(0, 10);
    return this.entries
      .filter((e) => e.type === "payment_settled" && e.actor === actor && e.data.direction !== "in" && e.data.asset === asset && e.ts.startsWith(day))
      .reduce((sum, e) => sum + BigInt(String(e.data.amount)), 0n);
  }
}
