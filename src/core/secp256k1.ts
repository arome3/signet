import { createHmac, generateKeyPairSync } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3";

/**
 * secp256k1 ECDSA as Ethereum uses it (Keccak-256 digests, 65-byte r || s || v signatures, public-key
 * recovery). Node's OpenSSL has the curve but only signs and verifies over the digests it knows (no
 * Keccak, no prehashed input, no recovery), and the repo has no secp256k1 library, so the curve math is
 * here: Jacobian points over BigInt, RFC 6979 nonces (HMAC-SHA256 from node:crypto), low-s signatures.
 * Keccak-256 comes from @noble/hashes (already installed with @concordium/web-sdk).
 *
 * Verification and recovery touch public data only. Signing is not constant-time: fine for a local agent
 * key in a CLI or test, but swap in @noble/curves (`secp256k1.sign(digest, key, { prehash: false })`)
 * before an agent signs where an attacker can time it. Cross-checked against OpenSSL in the tests, and
 * against Concordium's CIS-8 contract by a dry-run of a real registration (scripts/external-agent.ts).
 */
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G: J = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n, 1n];
const HALF_N = N >> 1n;

type J = [bigint, bigint, bigint];
const INF: J = [0n, 1n, 0n];

const mod = (a: bigint, m = P) => {
  const r = a % m;
  return r >= 0n ? r : r + m;
};

function inv(a: bigint, m: bigint): bigint {
  let [lo, hi] = [mod(a, m), m];
  let [x0, x1] = [1n, 0n];
  if (lo === 0n) throw new Error("no inverse");
  while (lo > 1n) {
    const q = hi / lo;
    [lo, hi] = [hi - q * lo, lo];
    [x0, x1] = [x1 - q * x0, x0];
  }
  return mod(x0, m);
}

function pow(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

function dbl([X, Y, Z]: J): J {
  if (Z === 0n || Y === 0n) return INF;
  const YY = (Y * Y) % P;
  const S = (4n * X * YY) % P;
  const M = (3n * X * X) % P;
  const X3 = mod(M * M - 2n * S);
  return [X3, mod(M * (S - X3) - 8n * YY * YY), (2n * Y * Z) % P];
}

function add(a: J, b: J): J {
  if (a[2] === 0n) return b;
  if (b[2] === 0n) return a;
  const [X1, Y1, Z1] = a;
  const [X2, Y2, Z2] = b;
  const Z1Z1 = (Z1 * Z1) % P;
  const Z2Z2 = (Z2 * Z2) % P;
  const U1 = (X1 * Z2Z2) % P;
  const U2 = (X2 * Z1Z1) % P;
  const S1 = (((Y1 * Z2) % P) * Z2Z2) % P;
  const S2 = (((Y2 * Z1) % P) * Z1Z1) % P;
  if (U1 === U2) return S1 === S2 ? dbl(a) : INF;
  const H = mod(U2 - U1);
  const R = mod(S2 - S1);
  const HH = (H * H) % P;
  const HHH = (H * HH) % P;
  const V = (U1 * HH) % P;
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), (((H * Z1) % P) * Z2) % P];
}

function mul(pt: J, k: bigint): J {
  let r = INF;
  let a = pt;
  while (k > 0n) {
    if (k & 1n) r = add(r, a);
    a = dbl(a);
    k >>= 1n;
  }
  return r;
}

function affine([X, Y, Z]: J): { x: bigint; y: bigint } | undefined {
  if (Z === 0n) return undefined;
  const zi = inv(Z, P);
  const zi2 = (zi * zi) % P;
  return { x: (X * zi2) % P, y: (((Y * zi2) % P) * zi) % P };
}

const toBig = (b: Uint8Array) => (b.length ? BigInt("0x" + Buffer.from(b).toString("hex")) : 0n);
const to32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

/** Point from a 33-byte compressed or 65-byte uncompressed SEC1 encoding; throws if not on the curve. */
function decode(pub: Uint8Array): J {
  if (pub.length === 65 && pub[0] === 4) {
    const x = toBig(pub.subarray(1, 33));
    const y = toBig(pub.subarray(33));
    if (x >= P || y >= P || mod(y * y - (x * x * x + 7n)) !== 0n) throw new Error("point not on curve");
    return [x, y, 1n];
  }
  if (pub.length === 33 && (pub[0] === 2 || pub[0] === 3)) return lift(toBig(pub.subarray(1)), pub[0] === 3);
  throw new Error("bad public key encoding");
}

function lift(x: bigint, odd: boolean): J {
  if (x >= P) throw new Error("x out of range");
  const y2 = mod(x * x * x + 7n);
  let y = pow(y2, (P + 1n) / 4n);
  if ((y * y) % P !== y2) throw new Error("point not on curve");
  if (((y & 1n) === 1n) !== odd) y = P - y;
  return [x, y, 1n];
}

function encode(pt: J, compressed: boolean): Uint8Array {
  const a = affine(pt);
  if (!a) throw new Error("point at infinity");
  if (compressed) return Buffer.concat([Buffer.from([a.y & 1n ? 3 : 2]), to32(a.x)]);
  return Buffer.concat([Buffer.from([4]), to32(a.x), to32(a.y)]);
}

function scalar(priv: Uint8Array): bigint {
  const d = toBig(priv);
  if (priv.length !== 32 || d <= 0n || d >= N) throw new Error("bad private key");
  return d;
}

export function getPublicKey(priv: Uint8Array, compressed = true): Uint8Array {
  return encode(mul(G, scalar(priv)), compressed);
}

/** Re-encodes a public key (compressed <-> uncompressed); throws if it is not a curve point. */
export function convertPublicKey(pub: Uint8Array, compressed: boolean): Uint8Array {
  return encode(decode(pub), compressed);
}

/** A fresh private key from OpenSSL's generator (32 bytes). */
export function randomPrivateKey(): Uint8Array {
  const jwk = generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export({ format: "jwk" });
  return Buffer.from(jwk.d!, "base64url");
}

export interface RecoverableSignature {
  r: bigint;
  s: bigint;
  /** 0 or 1 (2 and 3 only when r overflowed n, which practically never happens). */
  recovery: number;
}

/** RFC 6979 deterministic ECDSA over a 32-byte digest; s is normalised low (Ethereum, libsecp256k1). */
export function signDigest(digest: Uint8Array, priv: Uint8Array): RecoverableSignature {
  if (digest.length !== 32) throw new Error("digest must be 32 bytes");
  const d = scalar(priv);
  const z = mod(toBig(digest), N);
  const x = to32(d);
  const h = to32(z);
  const hmac = (k: Buffer, ...parts: Buffer[]) => createHmac("sha256", k).update(Buffer.concat(parts)).digest();
  let V = Buffer.alloc(32, 1);
  let K = Buffer.alloc(32, 0);
  K = hmac(K, V, Buffer.from([0]), x, h);
  V = hmac(K, V);
  K = hmac(K, V, Buffer.from([1]), x, h);
  V = hmac(K, V);
  for (;;) {
    V = hmac(K, V);
    const k = toBig(V);
    if (k > 0n && k < N) {
      const R = affine(mul(G, k))!;
      const r = mod(R.x, N);
      if (r !== 0n) {
        let s = mod(inv(k, N) * (z + r * d), N);
        if (s !== 0n) {
          let recovery = (R.y & 1n ? 1 : 0) | (R.x >= N ? 2 : 0);
          if (s > HALF_N) {
            s = N - s;
            recovery ^= 1;
          }
          return { r, s, recovery };
        }
      }
    }
    K = hmac(K, V, Buffer.from([0]));
    V = hmac(K, V);
  }
}

/** ECDSA verification over a 32-byte digest. High-s signatures are refused (malleable). */
export function verifyDigest(sig: { r: bigint; s: bigint }, digest: Uint8Array, pub: Uint8Array): boolean {
  try {
    const { r, s } = sig;
    if (digest.length !== 32 || r <= 0n || r >= N || s <= 0n || s > HALF_N) return false;
    const Q = decode(pub);
    const w = inv(s, N);
    const z = mod(toBig(digest), N);
    const X = affine(add(mul(G, mod(z * w, N)), mul(Q, mod(r * w, N))));
    return !!X && mod(X.x, N) === r;
  } catch {
    return false;
  }
}

/** The public key that made `sig` over `digest` (ecrecover); undefined when none does. */
export function recoverPublicKey(sig: RecoverableSignature, digest: Uint8Array, compressed = true): Uint8Array | undefined {
  try {
    const { r, s, recovery } = sig;
    if (digest.length !== 32 || r <= 0n || r >= N || s <= 0n || s >= N || recovery < 0 || recovery > 3) return undefined;
    const R = lift(recovery & 2 ? r + N : r, (recovery & 1) === 1);
    const ri = inv(r, N);
    const z = mod(toBig(digest), N);
    const Q = add(mul(R, mod(s * ri, N)), mul(G, mod(-z * ri, N)));
    return Q[2] === 0n ? undefined : encode(Q, compressed);
  } catch {
    return undefined;
  }
}

// ---- Ethereum -----------------------------------------------------------------------------------

export const keccak256 = (b: Uint8Array): Uint8Array => keccak_256(b);

/** EIP-191 version 0x45 ("personal_sign") digest of a message. */
export function personalDigest(message: Uint8Array | string): Uint8Array {
  const m = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
  return keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${m.length}`, "utf8"), m]));
}

/** personal_sign: 65 bytes r || s || v with v = 27 + recovery, as wallets return it. */
export function personalSign(message: Uint8Array | string, priv: Uint8Array): Uint8Array {
  const sig = signDigest(personalDigest(message), priv);
  return Buffer.concat([to32(sig.r), to32(sig.s), Buffer.from([27 + sig.recovery])]);
}

/** Parses a 65-byte r || s || v signature (v in 0, 1, 27 or 28). */
export function parseSignature65(sig: Uint8Array): RecoverableSignature | undefined {
  if (sig.length !== 65) return undefined;
  const v = sig[64];
  const recovery = v >= 27 ? v - 27 : v;
  if (recovery !== 0 && recovery !== 1) return undefined;
  return { r: toBig(sig.subarray(0, 32)), s: toBig(sig.subarray(32, 64)), recovery };
}

/**
 * True only if `sig` (65 bytes) is a personal_sign of `message` by `pub`: the key recovered with v must be
 * `pub` (CIS-8's rule for ethereum-personal-sign), and the signature must verify with low s.
 */
export function verifyPersonal(message: Uint8Array | string, sig: Uint8Array, pub: Uint8Array): boolean {
  const parsed = parseSignature65(sig);
  if (!parsed) return false;
  const digest = personalDigest(message);
  let want: Uint8Array;
  try {
    want = convertPublicKey(pub, true);
  } catch {
    return false;
  }
  const got = recoverPublicKey(parsed, digest, true);
  return !!got && Buffer.from(got).equals(Buffer.from(want)) && verifyDigest(parsed, digest, want);
}

/** EIP-55 checksummed Ethereum address of a public key (either encoding). */
export function ethAddress(pub: Uint8Array): string {
  const raw = convertPublicKey(pub, false);
  const hex = Buffer.from(keccak256(raw.subarray(1))).subarray(12).toString("hex");
  const h = Buffer.from(keccak256(Buffer.from(hex, "ascii"))).toString("hex");
  return "0x" + [...hex].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
}
