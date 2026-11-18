import { createHash, sign as edSign, verify as edVerify } from "node:crypto";
import { edPrivateKey, edPublicKey } from "./credential.js";

/**
 * HTTP Message Signatures (RFC 9421) in the Web Bot Auth profile (draft-ietf-webbotauth-httpsig-protocol),
 * Ed25519 only, so a merchant knows which agent sent a request before it quotes or settles, and so
 * Signet agents interoperate with Web Bot Auth, Visa TAP-style verifiers and x402's
 * http-message-signatures extension. Signet keys it to the agent's CIS-4 holder key: the signing key is
 * resolved from chain (the active mandate credential), not from a URL the request names.
 */
export const WBA_TAG = "web-bot-auth";
/** Visa Trusted Agent Protocol tag for payment requests (TAP's sample code; browsing uses agent-browser-auth). */
export const TAP_PAYER_TAG = "agent-payer-auth";
/** Visa TAP's sample code uses an 8-minute window; Signet uses it as the maximum. */
export const MAX_WINDOW_S = 8 * 60;
const DEFAULT_LABEL = "sig1";

export interface HttpRequestView {
  method: string;
  /** Host as the client targeted it (lowercase, port only when non-default). */
  authority: string;
  path: string;
  /** Lowercase header names. */
  headers: Record<string, string | undefined>;
  body?: string;
}

export interface ComponentId {
  name: string;
  key?: string;
  /** RFC 9421 `req`: in a response signature, the component comes from the request (the view's request fields). */
  req?: boolean;
}

const serializeId = (c: ComponentId) => `"${c.name}"${c.key !== undefined ? `;key="${c.key}"` : ""}${c.req ? ";req" : ""}`;

type Param = [string, string | number];
const serializeParams = (ps: Param[]) => ps.map(([k, v]) => `;${k}=${typeof v === "number" ? v : `"${v}"`}`).join("");

/** The signature base of RFC 9421 section 2.5 (no trailing newline). */
export function signatureBase(req: HttpRequestView, components: ComponentId[], params: Param[]): { base: string; input: string } {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const c of components) {
    const id = serializeId(c);
    if (seen.has(id)) throw new Error(`duplicate component ${id}`);
    seen.add(id);
    lines.push(`${id}: ${componentValue(req, c)}`);
  }
  const input = `(${components.map(serializeId).join(" ")})${serializeParams(params)}`;
  const base = [...lines, `"@signature-params": ${input}`].join("\n");
  if (/[^\x20-\x7e\n]/.test(base)) throw new Error("non-ASCII in signature base");
  return { base, input };
}

function componentValue(req: HttpRequestView, c: ComponentId): string {
  switch (c.name) {
    case "@method":
      return req.method.toUpperCase();
    case "@authority":
      return req.authority.toLowerCase();
    case "@path":
      return req.path;
    default: {
      if (c.name.startsWith("@")) throw new Error(`unsupported derived component ${c.name}`);
      const v = req.headers[c.name];
      if (v === undefined) throw new Error(`missing header ${c.name}`);
      if (c.key === undefined) return v.trim();
      // Dictionary member (Signature-Agent is a dictionary keyed by signature label).
      const m = parseDictionary(v)[c.key];
      if (m === undefined) throw new Error(`missing ${c.name} member ${c.key}`);
      return m;
    }
  }
}

/** Minimal Structured Field dictionary of sf-string / token members: `a="x", b=y`. */
export function parseDictionary(v: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /\s*([a-z*][a-z0-9_.*-]*)=("(?:[^"\\]|\\.)*"|[^,]*)\s*(?:,|$)/gy;
  let m: RegExpExecArray | null;
  while (re.lastIndex < v.length && (m = re.exec(v))) out[m[1]] = m[2].trim();
  return out;
}

/** RFC 7638 JWK thumbprint of an Ed25519 key (the Web Bot Auth keyid). */
export function jwkThumbprint(pubHex: string): string {
  const x = Buffer.from(pubHex, "hex").toString("base64url");
  return createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest("base64url");
}

export function contentDigest(body: string): string {
  return `sha-256=:${createHash("sha256").update(body, "utf8").digest("base64")}:`;
}

export interface SignOptions {
  /** Where the agent's key directory is published (Signature-Agent). */
  agentUrl: string;
  /** Extra headers to cover (lowercase), e.g. "payment-signature". */
  cover?: string[];
  nonce: string;
  created?: number;
  ttlSeconds?: number;
  tag?: string;
  /** Signature label (default sig1); several signatures can sit side by side under different labels. */
  label?: string;
}

/** Headers to add to the request: Signature-Agent, Signature-Input, Signature (and Content-Digest). */
export function signRequest(req: HttpRequestView, seedHex: string, pubHex: string, o: SignOptions): Record<string, string> {
  const LABEL = o.label ?? DEFAULT_LABEL;
  const created = o.created ?? Math.floor(Date.now() / 1000);
  const add: Record<string, string> = { "signature-agent": `${LABEL}="${o.agentUrl}"` };
  if (req.body !== undefined) add["content-digest"] = contentDigest(req.body);
  const view = { ...req, headers: { ...req.headers, ...add } };
  const components: ComponentId[] = [
    { name: "@method" },
    { name: "@authority" },
    { name: "@path" },
    ...(req.body !== undefined ? [{ name: "content-digest" }] : []),
    ...(o.cover ?? []).map((name) => ({ name })),
    { name: "signature-agent", key: LABEL },
  ];
  const params: Param[] = [
    ["created", created],
    ["expires", created + Math.min(o.ttlSeconds ?? 300, MAX_WINDOW_S)],
    ["keyid", jwkThumbprint(pubHex)],
    ["alg", "ed25519"],
    ["nonce", o.nonce],
    ["tag", o.tag ?? WBA_TAG],
  ];
  const { base, input } = signatureBase(view, components, params);
  const sig = edSign(null, Buffer.from(base, "ascii"), edPrivateKey(seedHex)).toString("base64");
  return { ...add, "signature-input": `${LABEL}=${input}`, signature: `${LABEL}=:${sig}:` };
}

export interface ParsedInput {
  components: ComponentId[];
  params: Param[];
  get(name: string): string | number | undefined;
}

/** Parses one Signature-Input member: `label=("a" "b";key="x");created=1;keyid="..."`. */
export function parseSignatureInput(header: string, label: string): ParsedInput | undefined {
  const at = header.indexOf(`${label}=(`);
  if (at < 0 || header.length > 4096) return undefined;
  const close = header.indexOf(")", at);
  if (close < 0) return undefined;
  const inner = header.slice(at + label.length + 2, close);
  const components: ComponentId[] = [];
  let m: RegExpExecArray | null;
  const idRe = /"([^"]+)"((?:;[a-z]+(?:="[^"]*")?)*)/g;
  while ((m = idRe.exec(inner))) {
    const key = /;key="([^"]*)"/.exec(m[2])?.[1];
    components.push({ name: m[1], ...(key !== undefined ? { key } : {}), ...(/;req(?![a-z=])/.test(m[2]) ? { req: true } : {}) });
  }
  const rest = header.slice(close + 1).split(",")[0];
  const params: Param[] = [];
  const pRe = /;([a-z]+)=("([^"]*)"|-?\d+)/g;
  while ((m = pRe.exec(rest))) params.push([m[1], m[3] !== undefined ? m[3] : Number(m[2])]);
  return { components, params, get: (n) => params.find(([k]) => k === n)?.[1] };
}

export interface VerifyOptions {
  /** Expected signing key (the agent's active credential holder key). */
  pubHex: string;
  now?: number;
  /** Components that must be covered. */
  require?: string[];
  /** Returns true if the nonce was seen before (replay); records it otherwise. */
  nonceSeen?: (nonce: string, expires: number) => boolean;
  /** Signature label to verify (default sig1). */
  label?: string;
  /** Required tag (default web-bot-auth). */
  tag?: string;
  /** Directory binding signatures carry no nonce (the draft requires none there). */
  nonceOptional?: boolean;
}

/** Combines signature header sets (one per label) into single dictionary headers. */
export function mergeSignatureHeaders(...sets: Record<string, string>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const set of sets)
    for (const [k, v] of Object.entries(set)) out[k] = out[k] === undefined || k === "content-digest" ? v : `${out[k]}, ${v}`;
  return out;
}

export function verifyRequest(req: HttpRequestView, o: VerifyOptions): string[] {
  const LABEL = o.label ?? DEFAULT_LABEL;
  const input = req.headers["signature-input"];
  const sigHeader = req.headers["signature"];
  if (!input || !sigHeader) return ["request_unsigned"];
  const p = parseSignatureInput(input, LABEL);
  const sm = new RegExp(`${LABEL}=:([A-Za-z0-9+/=]+):`).exec(sigHeader);
  if (!p || !sm) return ["request_signature_malformed"];
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const created = p.get("created");
  const expires = p.get("expires");
  const nonce = p.get("nonce");
  const issues: string[] = [];
  if (p.get("tag") !== (o.tag ?? WBA_TAG)) issues.push("request_signature_tag");
  if (p.get("alg") !== undefined && p.get("alg") !== "ed25519") issues.push("request_signature_alg");
  if (p.get("keyid") !== jwkThumbprint(o.pubHex)) issues.push("request_key_unknown");
  if (typeof created !== "number" || typeof expires !== "number" || created > now + 60 || expires < now || expires - created > MAX_WINDOW_S) issues.push("request_expired");
  const ids = new Set(p.components.map((c) => c.name));
  for (const r of ["@authority", ...(o.require ?? [])]) if (!ids.has(r)) issues.push(`request_component_missing:${r}`);
  if (req.body !== undefined && req.headers["content-digest"] !== contentDigest(req.body)) issues.push("request_body_digest");
  if (issues.length) return issues;
  try {
    const { base } = signatureBase(req, p.components, p.params);
    if (!edVerify(null, Buffer.from(base, "ascii"), edPublicKey(o.pubHex), Buffer.from(sm[1], "base64"))) return ["request_signature_invalid"];
  } catch {
    return ["request_signature_invalid"];
  }
  if (o.nonceOptional && nonce === undefined) return [];
  if (typeof nonce !== "string" || !nonce) return ["request_nonce_missing"];
  if (o.nonceSeen?.(nonce, expires as number)) return ["request_replayed"];
  return [];
}

/** The agent's key directory (application/http-message-signatures-directory+json). */
export function keyDirectory(pubHex: string) {
  return { keys: [{ kty: "OKP", crv: "Ed25519", x: Buffer.from(pubHex, "hex").toString("base64url"), kid: jwkThumbprint(pubHex), use: "sig", alg: "Ed25519" }] };
}

export const DIRECTORY_MEDIA_TYPE = "application/http-message-signatures-directory+json";
export const DIRECTORY_TAG = "http-message-signatures-directory";

/**
 * The directory response an agent's Signature-Agent URL serves (draft-ietf-webbotauth-httpsig-protocol-01,
 * 5.5 and Appendix B.1): the JWK Set, and, when the signing seed is at hand, one signature per key over
 * ("@authority";req "content-digest") tagged http-message-signatures-directory, which proves the host
 * serving the directory holds the key. Signet merchants do not need it (they resolve the key from the
 * mandate credential on chain); third-party Web Bot Auth verifiers do.
 */
export function directoryResponse(authority: string, pubHex: string, seedHex?: string, now = Math.floor(Date.now() / 1000)): { headers: Record<string, string>; body: string } {
  const body = JSON.stringify(keyDirectory(pubHex));
  const headers: Record<string, string> = { "content-type": DIRECTORY_MEDIA_TYPE, "cache-control": "max-age=300", "content-digest": contentDigest(body) };
  if (!seedHex) return { headers, body };
  const view: HttpRequestView = { method: "GET", authority, path: "/", headers: { "content-digest": headers["content-digest"] } };
  const params: Param[] = [["created", now], ["expires", now + MAX_WINDOW_S], ["keyid", jwkThumbprint(pubHex)], ["alg", "ed25519"], ["tag", DIRECTORY_TAG]];
  const { base, input } = signatureBase(view, [{ name: "@authority", req: true }, { name: "content-digest" }], params);
  const sig = edSign(null, Buffer.from(base, "ascii"), edPrivateKey(seedHex)).toString("base64");
  return { headers: { ...headers, "signature-input": `binding=${input}`, signature: `binding=:${sig}:` }, body };
}

/**
 * What a third-party Web Bot Auth verifier does with only the draft and the request: fetch the
 * Signature-Agent URL as a JWK Set, take the key whose thumbprint is the keyid, verify. Used in tests to
 * show Signet agents verify outside Signet. Checks the directory's own binding signature when present.
 */
export async function verifyViaDirectory(req: HttpRequestView, fetchFn: typeof fetch, o: { label?: string; now?: number } = {}): Promise<string[]> {
  const label = o.label ?? DEFAULT_LABEL;
  const raw = parseDictionary(req.headers["signature-agent"] ?? "")[label];
  if (!raw || !/^"https?:\/\/[^"\s]+"$/.test(raw)) return ["signature_agent_missing"];
  const url = new URL(raw.slice(1, -1));
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { accept: DIRECTORY_MEDIA_TYPE }, redirect: "manual" });
  } catch {
    return ["directory_unreachable"];
  }
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").startsWith(DIRECTORY_MEDIA_TYPE)) return ["directory_unavailable"];
  const body = await res.text();
  let keys: { kty?: string; crv?: string; x?: string }[];
  try {
    keys = (JSON.parse(body) as { keys?: typeof keys }).keys ?? [];
  } catch {
    return ["directory_malformed"];
  }
  const keyid = parseSignatureInput(req.headers["signature-input"] ?? "", label)?.get("keyid");
  const jwk = keys.find((k) => k.kty === "OKP" && k.crv === "Ed25519" && typeof k.x === "string" && jwkThumbprint(Buffer.from(k.x, "base64url").toString("hex")) === keyid);
  if (!jwk) return ["request_key_unknown"];
  const pubHex = Buffer.from(jwk.x!, "base64url").toString("hex");
  // The directory's binding signature, when present, must be valid for this host and this exact body.
  const bInput = res.headers.get("signature-input");
  if (bInput) {
    const issues = verifyRequest(
      { method: "GET", authority: url.host, path: "/", headers: { "signature-input": bInput, signature: res.headers.get("signature") ?? "", "content-digest": res.headers.get("content-digest") ?? undefined }, body },
      { pubHex, label: "binding", tag: DIRECTORY_TAG, require: ["content-digest"], now: o.now, nonceOptional: true },
    );
    if (issues.length) return issues.map((i) => `directory_${i}`);
  }
  return verifyRequest(req, { pubHex, label, now: o.now });
}
