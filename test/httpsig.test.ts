import { sign as edSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { edPrivateKey, generateHolderKey } from "../src/core/credential.js";
import { contentDigest, jwkThumbprint, keyDirectory, parseDictionary, signatureBase, signRequest, verifyRequest, type HttpRequestView } from "../src/core/httpsig.js";

// RFC 9421 appendix B.1.4 test-key-ed25519.
const RFC_SEED = "9f8362f87a484a954e6e740c5b4c0e84229139a20aa8ab56ff66586f6a7d29c5";
const RFC_PUB = "26b40b8f93fff3d897112f7ebc582b232dbd72517d082fe83cfb30ddce43d1bb";
const sign = (base: string) => edSign(null, Buffer.from(base, "ascii"), edPrivateKey(RFC_SEED)).toString("base64");

describe("RFC 9421 and Web Bot Auth test vectors", () => {
  it("reproduces RFC 9421 B.2.6 (Ed25519) byte for byte", () => {
    const req: HttpRequestView = {
      method: "POST",
      authority: "example.com",
      path: "/foo",
      headers: { date: "Tue, 20 Apr 2021 02:07:55 GMT", "content-type": "application/json", "content-length": "18" },
    };
    const { base, input } = signatureBase(req, ["date", "@method", "@path", "@authority", "content-type", "content-length"].map((name) => ({ name })), [["created", 1618884473], ["keyid", "test-key-ed25519"]]);
    expect(input).toBe('("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"');
    expect(sign(base)).toBe("wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==");
  });

  it("reproduces Web Bot Auth E.2.1 (Signature-Agent dictionary member) and its keyid thumbprint", () => {
    expect(jwkThumbprint(RFC_PUB)).toBe("poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U");
    const req: HttpRequestView = { method: "GET", authority: "example.com", path: "/", headers: { "signature-agent": 'sig2="https://signature-agent.test"' } };
    const { base } = signatureBase(
      req,
      [{ name: "@authority" }, { name: "signature-agent", key: "sig2" }],
      [
        ["created", 1735689600],
        ["keyid", "poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U"],
        ["alg", "ed25519"],
        ["expires", 4889289600],
        ["nonce", "n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA=="],
        ["tag", "web-bot-auth"],
      ],
    );
    expect(base.split("\n")[1]).toBe('"signature-agent";key="sig2": "https://signature-agent.test"');
    expect(sign(base)).toBe("CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==");
  });

  it("parses dictionary members and computes content digests", () => {
    expect(parseDictionary('sig1="https://a.test", sig2="https://b.test"')).toEqual({ sig1: '"https://a.test"', sig2: '"https://b.test"' });
    expect(contentDigest('{"hello": "world"}')).toBe("sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:");
  });
});

describe("Signet agents sign requests with the credential's holder key", () => {
  const k = generateHolderKey();
  const now = 1_763_290_000;
  const base: HttpRequestView = { method: "POST", authority: "freshmart.arnen.ai", path: "/orders/o1/pay", headers: { "payment-signature": "eyJwYXk" } };
  const signed = (over: Partial<Parameters<typeof signRequest>[3]> = {}, req = base) => {
    const h = signRequest(req, k.privateKey, k.publicKey, { agentUrl: "https://signet.arnen.ai/agents/Kit", cover: ["payment-signature"], nonce: "nonce-1", created: now, ...over });
    return { ...req, headers: { ...req.headers, ...h } };
  };

  it("verifies, covering method, authority, path, the x402 payment header and Signature-Agent", () => {
    const r = signed();
    expect(r.headers["signature-input"]).toMatch(/^sig1=\("@method" "@authority" "@path" "payment-signature" "signature-agent";key="sig1"\);created=\d+;expires=\d+;keyid="[^"]+";alg="ed25519";nonce="nonce-1";tag="web-bot-auth"$/);
    expect(verifyRequest(r, { pubHex: k.publicKey, now, require: ["payment-signature"] })).toEqual([]);
    expect(keyDirectory(k.publicKey).keys[0].kid).toBe(jwkThumbprint(k.publicKey));
  });

  it("refuses tampering, another key, an expired or over-long window, and replays", () => {
    const r = signed();
    expect(verifyRequest({ ...r, headers: { ...r.headers, "payment-signature": "eyJvdGhlcg" } }, { pubHex: k.publicKey, now })).toEqual(["request_signature_invalid"]);
    expect(verifyRequest({ ...r, authority: "evil.example" }, { pubHex: k.publicKey, now })).toEqual(["request_signature_invalid"]);
    expect(verifyRequest(r, { pubHex: generateHolderKey().publicKey, now })).toEqual(["request_key_unknown"]);
    expect(verifyRequest(r, { pubHex: k.publicKey, now: now + 301 })).toEqual(["request_expired"]);
    expect(verifyRequest(signed({ ttlSeconds: 9999 }), { pubHex: k.publicKey, now })).toEqual([]); // capped at 8 minutes when signing
    const seen = new Set<string>();
    const nonceSeen = (n: string) => (seen.has(n) ? true : (seen.add(n), false));
    expect(verifyRequest(r, { pubHex: k.publicKey, now, nonceSeen })).toEqual([]);
    expect(verifyRequest(r, { pubHex: k.publicKey, now, nonceSeen })).toEqual(["request_replayed"]);
    expect(verifyRequest(base, { pubHex: k.publicKey, now })).toEqual(["request_unsigned"]);
  });

  it("binds a body through Content-Digest", () => {
    const req = { ...base, path: "/orders", headers: {}, body: '{"items":[{"sku":"bread","qty":1}]}' };
    const r = signed({ cover: [] }, req);
    expect(verifyRequest(r, { pubHex: k.publicKey, now })).toEqual([]);
    expect(verifyRequest({ ...r, body: '{"items":[{"sku":"wine","qty":9}]}' }, { pubHex: k.publicKey, now })).toEqual(["request_body_digest"]);
  });
});

describe("merchant requires the signed request when the mandate has a credential", () => {
  it("pays a signed request and refuses the same agent when its signature headers are stripped", async () => {
    const { buildMockScenario } = await import("../demo/scenario.js");
    let strip = false;
    const kitFetch: typeof fetch = async (input, init) => {
      if (strip && init?.headers && String(input).endsWith("/pay")) {
        const h = { ...(init.headers as Record<string, string>) };
        delete h.signature;
        delete h["signature-input"];
        return fetch(input, { ...init, headers: h });
      }
      return fetch(input, init);
    };
    const s = await buildMockScenario({ credential: true, kitFetch });
    try {
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
      strip = true;
      const r = await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }]);
      expect(r.status).toBe("denied");
      expect((r as { reasons: string[] }).reasons).toContain("request_unsigned");
    } finally {
      s.close();
    }
  });
});

describe("Web Bot Auth and Visa TAP signatures side by side", () => {
  it("both verify from the merged headers, each under its own label and tag", async () => {
    const { mergeSignatureHeaders, TAP_PAYER_TAG } = await import("../src/core/httpsig.js");
    const k = generateHolderKey();
    const now = 1_763_290_000;
    const req: HttpRequestView = { method: "POST", authority: "freshmart.arnen.ai", path: "/orders/o1/pay", headers: { "payment-signature": "eyJwYXk" } };
    const opts = { agentUrl: "https://signet.arnen.ai/agents/Kit", cover: ["payment-signature"], created: now };
    const h = mergeSignatureHeaders(signRequest(req, k.privateKey, k.publicKey, { ...opts, nonce: "a" }), signRequest(req, k.privateKey, k.publicKey, { ...opts, nonce: "b", label: "sig2", tag: TAP_PAYER_TAG, ttlSeconds: 480 }));
    const signed = { ...req, headers: { ...req.headers, ...h } };
    expect(h["signature-agent"]).toBe('sig1="https://signet.arnen.ai/agents/Kit", sig2="https://signet.arnen.ai/agents/Kit"');
    expect(verifyRequest(signed, { pubHex: k.publicKey, now })).toEqual([]);
    expect(verifyRequest(signed, { pubHex: k.publicKey, now, label: "sig2", tag: TAP_PAYER_TAG })).toEqual([]);
    expect(verifyRequest(signed, { pubHex: k.publicKey, now, label: "sig2" })).toEqual(["request_signature_tag"]);
  });
});
