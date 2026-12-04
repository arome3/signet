import { createHash, sign as edSign, verify as edVerify } from "node:crypto";
import { edPrivateKey, edPublicKey, holderPublicKey } from "./credential.js";

/**
 * Transparency-log primitives in the C2SP formats (github.com/C2SP/C2SP), Ed25519 only:
 *  - RFC 9162 Merkle tree hash, inclusion and consistency proofs (leaf H(0x00||d), node H(0x01||l||r));
 *  - signed notes (c2sp.org/signed-note): text, blank line, "— <name> base64(keyID || sig)" lines,
 *    key ID = SHA-256(name || "\n" || type || pubkey)[:4]; vkey "<name>+<hex keyID>+base64(type||pubkey)";
 *  - checkpoints (c2sp.org/tlog-checkpoint): origin, tree size, base64 root, signed by the log (type 0x01);
 *  - checkpoint cosignatures (c2sp.org/tlog-cosignature): Ed25519 over "cosignature/v1\ntime <t>\n" plus
 *    the checkpoint body; signature = keyID(type 0x04) || 8-byte big-endian time || signature.
 */
const H = (...parts: Uint8Array[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
export const leafHash = (d: Uint8Array) => H(Buffer.from([0]), d);
const node = (l: Uint8Array, r: Uint8Array) => H(Buffer.from([1]), l, r);
const largestPow2Below = (n: number) => 2 ** Math.floor(Math.log2(n - 1));

/** MTH over already-hashed leaves. */
export function treeHash(leaves: Buffer[], lo = 0, hi = leaves.length): Buffer {
  const n = hi - lo;
  if (n === 0) return H();
  if (n === 1) return leaves[lo];
  const k = largestPow2Below(n);
  return node(treeHash(leaves, lo, lo + k), treeHash(leaves, lo + k, hi));
}

export function inclusionProof(leaves: Buffer[], m: number, lo = 0, hi = leaves.length): Buffer[] {
  const n = hi - lo;
  if (n <= 1) return [];
  const k = largestPow2Below(n);
  return m < k ? [...inclusionProof(leaves, m, lo, lo + k), treeHash(leaves, lo + k, hi)] : [...inclusionProof(leaves, m - k, lo + k, hi), treeHash(leaves, lo, lo + k)];
}

export function verifyInclusion(leaf: Buffer, index: number, size: number, proof: Buffer[], root: Buffer): boolean {
  if (index >= size) return false;
  let fn = index;
  let sn = size - 1;
  let r = leaf;
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn & 1 || fn === sn) {
      r = node(p, r);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else r = node(r, p);
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && r.equals(root);
}

function subproof(leaves: Buffer[], m: number, lo: number, hi: number, b: boolean): Buffer[] {
  const n = hi - lo;
  if (m === n) return b ? [] : [treeHash(leaves, lo, hi)];
  const k = largestPow2Below(n);
  return m <= k ? [...subproof(leaves, m, lo, lo + k, b), treeHash(leaves, lo + k, hi)] : [...subproof(leaves, m - k, lo + k, hi, false), treeHash(leaves, lo, lo + k)];
}

/** Proof that the tree of size `m` is a prefix of the tree of all `leaves`. */
export function consistencyProof(leaves: Buffer[], m: number): Buffer[] {
  if (m <= 0 || m > leaves.length) return [];
  return subproof(leaves, m, 0, leaves.length, true);
}

export function verifyConsistency(first: number, second: number, firstRoot: Buffer, secondRoot: Buffer, proof: Buffer[]): boolean {
  if (first > second) return false;
  if (first === second) return proof.length === 0 && firstRoot.equals(secondRoot);
  if (first === 0) return proof.length === 0;
  const path = (first & (first - 1)) === 0 ? [firstRoot, ...proof] : [...proof];
  if (path.length === 0) return false;
  let fn = first - 1;
  let sn = second - 1;
  while (fn & 1) {
    fn >>= 1;
    sn >>= 1;
  }
  let fr = path[0];
  let sr = path[0];
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (fn & 1 || fn === sn) {
      fr = node(c, fr);
      sr = node(c, sr);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) {
        fn >>= 1;
        sn >>= 1;
      }
    } else sr = node(sr, c);
    fn >>= 1;
    sn >>= 1;
  }
  return fr.equals(firstRoot) && sr.equals(secondRoot) && sn === 0;
}

// ---- Signed notes, checkpoints, cosignatures -----------------------------------------------------

export const SIG_ED25519 = 0x01;
export const SIG_COSIGNATURE_V1 = 0x04;

export function keyId(name: string, type: number, pubHex: string): Buffer {
  return H(Buffer.from(name, "utf8"), Buffer.from([0x0a, type]), Buffer.from(pubHex, "hex")).subarray(0, 4);
}

export function vkey(name: string, type: number, pubHex: string): string {
  return `${name}+${keyId(name, type, pubHex).toString("hex")}+${Buffer.concat([Buffer.from([type]), Buffer.from(pubHex, "hex")]).toString("base64")}`;
}

export function parseVkey(v: string): { name: string; type: number; pubHex: string; id: Buffer } {
  // Split on the first two "+" only: the base64 key may itself contain "+".
  const a = v.indexOf("+");
  const b = v.indexOf("+", a + 1);
  if (a < 1 || b < 0) throw new Error("bad vkey");
  const [name, idHex, b64] = [v.slice(0, a), v.slice(a + 1, b), v.slice(b + 1)];
  const raw = Buffer.from(b64 ?? "", "base64");
  if (!name || !/^[0-9a-f]{8}$/.test(idHex ?? "") || raw.length !== 33) throw new Error("bad vkey");
  const pubHex = raw.subarray(1).toString("hex");
  const id = keyId(name, raw[0], pubHex);
  if (id.toString("hex") !== idHex) throw new Error("vkey id mismatch");
  return { name, type: raw[0], pubHex, id };
}

export interface Checkpoint {
  origin: string;
  size: number;
  root: Buffer;
}

export const checkpointBody = (c: Checkpoint) => `${c.origin}\n${c.size}\n${c.root.toString("base64")}\n`;

export function parseCheckpointBody(text: string): Checkpoint {
  const lines = text.split("\n");
  if (lines.length < 4 || lines[lines.length - 1] !== "" || !/^\d+$/.test(lines[1])) throw new Error("bad checkpoint");
  const root = Buffer.from(lines[2], "base64");
  if (root.length !== 32 || root.toString("base64") !== lines[2]) throw new Error("bad checkpoint root");
  return { origin: lines[0], size: Number(lines[1]), root };
}

const sigLine = (name: string, bytes: Buffer) => `— ${name} ${bytes.toString("base64")}\n`;

/** The log's own signature line over `text` (type 0x01). */
export function signNoteLine(text: string, name: string, seedHex: string): string {
  const pub = holderPublicKey(seedHex);
  return sigLine(name, Buffer.concat([keyId(name, SIG_ED25519, pub), edSign(null, Buffer.from(text, "utf8"), edPrivateKey(seedHex))]));
}

export const cosignMessage = (c: Checkpoint, time: number) => `cosignature/v1\ntime ${time}\n${checkpointBody(c)}`;

export function cosignLine(c: Checkpoint, name: string, seedHex: string, time: number): string {
  const pub = holderPublicKey(seedHex);
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(time));
  return sigLine(name, Buffer.concat([keyId(name, SIG_COSIGNATURE_V1, pub), ts, edSign(null, Buffer.from(cosignMessage(c, time), "utf8"), edPrivateKey(seedHex))]));
}

export interface SignedNote {
  text: string;
  sigs: { name: string; bytes: Buffer }[];
}

export function parseNote(note: string): SignedNote {
  if (note.length > 64 * 1024) throw new Error("note too long");
  const at = note.lastIndexOf("\n\n");
  if (at < 0 || !note.endsWith("\n")) throw new Error("not a signed note");
  const text = note.slice(0, at + 1);
  const sigs = note
    .slice(at + 2, -1)
    .split("\n")
    .map((l) => {
      const m = /^— (\S+) ([A-Za-z0-9+/=]+)$/.exec(l);
      if (!m) throw new Error("bad signature line");
      const bytes = Buffer.from(m[2], "base64");
      if (bytes.toString("base64") !== m[2]) throw new Error("non-canonical base64");
      return { name: m[1], bytes };
    });
  if (sigs.length === 0 || sigs.length > 100) throw new Error("bad signature count");
  return { text, sigs };
}

/** True if the note carries a valid log signature (type 0x01) by `logVkey`. */
export function verifyLogSignature(n: SignedNote, logVkey: string): boolean {
  const k = parseVkey(logVkey);
  if (k.type !== SIG_ED25519) return false;
  return n.sigs.some((s) => s.name === k.name && s.bytes.length === 68 && s.bytes.subarray(0, 4).equals(k.id) && edVerify(null, Buffer.from(n.text, "utf8"), edPublicKey(k.pubHex), s.bytes.subarray(4)));
}

/** The cosignature time if the note carries a valid cosignature/v1 by `witnessVkey`, else undefined. */
export function verifyCosignature(n: SignedNote, witnessVkey: string): number | undefined {
  const k = parseVkey(witnessVkey);
  if (k.type !== SIG_COSIGNATURE_V1) return undefined;
  const c = parseCheckpointBody(n.text);
  for (const s of n.sigs) {
    if (s.name !== k.name || s.bytes.length !== 76 || !s.bytes.subarray(0, 4).equals(k.id)) continue;
    const time = Number(s.bytes.readBigUInt64BE(4));
    if (edVerify(null, Buffer.from(cosignMessage(c, time), "utf8"), edPublicKey(k.pubHex), s.bytes.subarray(12))) return time;
  }
  return undefined;
}

/** Ed25519 verification as a promise, so browsers can use WebCrypto (web/src/verify.ts) and Node its own. */
export type Ed25519Verify = (pubHex: string, message: Uint8Array, signature: Uint8Array) => Promise<boolean>;
export const nodeEd25519: Ed25519Verify = async (pubHex, message, signature) => edVerify(null, message, edPublicKey(pubHex), signature);

/** verifyLogSignature with a pluggable Ed25519 check. */
export async function logSignatureValid(n: SignedNote, logVkey: string, ed: Ed25519Verify): Promise<boolean> {
  const k = parseVkey(logVkey);
  if (k.type !== SIG_ED25519) return false;
  for (const s of n.sigs) {
    if (s.name !== k.name || s.bytes.length !== 68 || !s.bytes.subarray(0, 4).equals(k.id)) continue;
    if (await ed(k.pubHex, Buffer.from(n.text, "utf8"), s.bytes.subarray(4))) return true;
  }
  return false;
}

/** verifyCosignature with a pluggable Ed25519 check: the cosignature time, or undefined. */
export async function cosignatureTime(n: SignedNote, witnessVkey: string, ed: Ed25519Verify): Promise<number | undefined> {
  const k = parseVkey(witnessVkey);
  if (k.type !== SIG_COSIGNATURE_V1) return undefined;
  const c = parseCheckpointBody(n.text);
  for (const s of n.sigs) {
    if (s.name !== k.name || s.bytes.length !== 76 || !s.bytes.subarray(0, 4).equals(k.id)) continue;
    const time = Number(s.bytes.readBigUInt64BE(4));
    if (await ed(k.pubHex, Buffer.from(cosignMessage(c, time), "utf8"), s.bytes.subarray(12))) return time;
  }
  return undefined;
}
