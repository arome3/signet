import { describe, expect, it } from "vitest";
import { generateHolderKey } from "../src/core/credential.js";
import { AuditLedger } from "../src/core/ledger.js";
import {
  checkpointBody,
  consistencyProof,
  cosignLine,
  inclusionProof,
  leafHash,
  parseNote,
  signNoteLine,
  treeHash,
  verifyConsistency,
  verifyCosignature,
  verifyInclusion,
  verifyLogSignature,
  vkey,
  SIG_COSIGNATURE_V1,
  SIG_ED25519,
} from "../src/core/tlog.js";
import { checkLogView, LogPublisher, Witness } from "../src/core/witness.js";

const RFC8032_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const RFC8032_PUB = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const abc = ["a", "b", "c"].map((s) => leafHash(Buffer.from(s)));

describe("RFC 9162 Merkle trees", () => {
  it("matches known roots", () => {
    expect(treeHash([]).toString("base64")).toBe("47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
    expect(treeHash(abc).toString("base64")).toBe("NmQuc8JUCrEh46a/lUWwokmCzYMOsT080Z3jzmwCHsE=");
    expect(treeHash(abc.slice(0, 2)).toString("base64")).toBe("sTeYX/SE+2ANuTEHx3sDZcgNePW0Kd7Q/Zc2HQd5mes=");
    expect(consistencyProof(abc, 2).map((b) => b.toString("base64"))).toEqual(["WX/LMSgtNGVMIA00GPylcFxkjr8ybsc9jd7xGEH4dtg="]);
  });

  it("every inclusion and consistency proof verifies for trees up to 33 leaves, and tampering fails", () => {
    const leaves = Array.from({ length: 33 }, (_, i) => leafHash(Buffer.from(`leaf-${i}`)));
    for (let n = 1; n <= leaves.length; n++) {
      const t = leaves.slice(0, n);
      const root = treeHash(t);
      for (let m = 0; m < n; m++) {
        const p = inclusionProof(t, m);
        expect(verifyInclusion(t[m], m, n, p, root)).toBe(true);
        if (n > 1) expect(verifyInclusion(t[(m + 1) % n], m, n, p, root)).toBe(false);
      }
      for (let m = 1; m <= n; m++) {
        const p = consistencyProof(t, m);
        expect(verifyConsistency(m, n, treeHash(t.slice(0, m)), root, p)).toBe(true);
        if (m < n) expect(verifyConsistency(m, n, treeHash([leafHash(Buffer.from("forged")), ...t.slice(1, m)]), root, p)).toBe(false);
      }
    }
  });
});

describe("C2SP signed notes, checkpoints and cosignatures", () => {
  const cp = { origin: "example.com/signet-log", size: 3, root: treeHash(abc) };
  it("reproduces the worked example (RFC 8032 test key 1)", () => {
    expect(vkey("example.com/signet-log", SIG_ED25519, RFC8032_PUB)).toBe("example.com/signet-log+54bb7125+AddamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea");
    expect(signNoteLine(checkpointBody(cp), "example.com/signet-log", RFC8032_SEED)).toBe("— example.com/signet-log VLtxJUfSkIxghlSbIHPeCUidjQdeyjVGfzJWBEw94Wek9aoDl3B7g+bWCY6m+61PrEW6plRGtsQXOSoSu0ZtvCTO5A4=\n");
    expect(cosignLine(cp, "example.com/witness1", RFC8032_SEED, 1763251200)).toBe("— example.com/witness1 HGpuVAAAAABpGRQAkpTGUl0YuAOxzdmXCheLZKviExfnnPNmYCXguBjUSxfpzvaZgY3jIDh0pMkdekB57IUy0x+TjF41RqrKnUiTDw==\n");
  });

  it("verifies log signatures and cosignatures by vkey, and rejects other keys", () => {
    const text = checkpointBody(cp);
    const note = parseNote(`${text}\n${signNoteLine(text, cp.origin, RFC8032_SEED)}${cosignLine(cp, "example.com/witness1", RFC8032_SEED, 1763251200)}`);
    expect(verifyLogSignature(note, vkey(cp.origin, SIG_ED25519, RFC8032_PUB))).toBe(true);
    expect(verifyCosignature(note, vkey("example.com/witness1", SIG_COSIGNATURE_V1, RFC8032_PUB))).toBe(1763251200);
    const other = generateHolderKey();
    expect(verifyLogSignature(note, vkey(cp.origin, SIG_ED25519, other.publicKey))).toBe(false);
    expect(verifyCosignature(note, vkey("example.com/witness1", SIG_COSIGNATURE_V1, other.publicKey))).toBeUndefined();
  });
});

describe("witnessed log: a merchant cannot show two histories", () => {
  const logKey = generateHolderKey();
  const witnessKey = generateHolderKey();
  const setup = () => {
    const ledger = new AuditLedger();
    const pub = new LogPublisher("freshmart.example/signet-log", logKey.privateKey, ledger);
    const witness = new Witness("witness.example", witnessKey.privateKey, new Map([[pub.origin, pub.vkey]]));
    return { ledger, pub, witness, send: (b: string) => witness.addCheckpoint(b) };
  };

  it("cosigns growing checkpoints and the buyer accepts them", async () => {
    const { ledger, pub, send, witness } = setup();
    ledger.append({ type: "request", actor: "Kit", data: { n: 1 } });
    const first = await pub.publish(send);
    expect(first.witnessed).toBe(true);
    const v1 = checkLogView(first.note, undefined, [], { witnessVkeys: [witness.vkey], requireWitness: true });
    expect(v1.issues).toEqual([]);
    ledger.append({ type: "payment_settled", actor: "Kit", data: { amount: "1" } });
    ledger.append({ type: "delivery", actor: "Kit", data: {} });
    const second = await pub.publish(send);
    const proof = pub.consistency(v1.view!.size, second.checkpoint.size).map((b) => b.toString("base64"));
    expect(checkLogView(second.note, v1.view, proof, { witnessVkeys: [witness.vkey], requireWitness: true }).issues).toEqual([]);
  });

  it("refuses to cosign a rewritten history, and the buyer detects a fork it is shown", async () => {
    const { ledger, pub, send, witness } = setup();
    ledger.append({ type: "request", actor: "Kit", data: { n: 1 } });
    ledger.append({ type: "payment_rejected", actor: "Kit", data: { reasons: ["price_mismatch"] } });
    const honest = await pub.publish(send);
    // The merchant rebuilds its log without the refusal and tries again.
    const forked = new AuditLedger();
    forked.append({ type: "request", actor: "Kit", data: { n: 1 } });
    forked.append({ type: "payment_settled", actor: "Kit", data: { amount: "9" } });
    forked.append({ type: "delivery", actor: "Kit", data: {} });
    const liar = new LogPublisher(pub.origin, logKey.privateKey, forked);
    const lie = await liar.publish(send);
    expect(lie.witnessed).toBe(false);
    // A buyer who saw the honest checkpoint is shown the forked one (unwitnessed): refused either way.
    const seen = checkLogView(honest.note, undefined, [], { witnessVkeys: [witness.vkey] }).view!;
    const r = checkLogView(lie.note, seen, liar.consistency(seen.size, lie.checkpoint.size).map((b) => b.toString("base64")), { witnessVkeys: [witness.vkey], requireWitness: true });
    expect(r.issues).toEqual(expect.arrayContaining(["log_unwitnessed", "log_split_view"]));
  });

  it("speaks the witness protocol: unknown log 404, bad signature 403, stale size 409, bad proof 422", async () => {
    const { ledger, pub, witness } = setup();
    ledger.append({ type: "request", actor: "Kit", data: {} });
    const { note } = pub.checkpoint();
    expect((await witness.addCheckpoint(`old 0\n\n${note}`)).status).toBe(200);
    expect(await witness.addCheckpoint(`old 0\n\n${note}`)).toMatchObject({ status: 409, body: "1\n", contentType: "text/x.tlog.size" });
    const stranger = new LogPublisher("other.example/log", logKey.privateKey, ledger);
    expect((await witness.addCheckpoint(`old 0\n\n${stranger.checkpoint().note}`)).status).toBe(404);
    const impostor = new LogPublisher(pub.origin, generateHolderKey().privateKey, ledger);
    expect((await witness.addCheckpoint(`old 1\n\n${impostor.checkpoint().note}`)).status).toBe(403);
    ledger.append({ type: "delivery", actor: "Kit", data: {} });
    ledger.append({ type: "delivery", actor: "Kit", data: {} });
    expect((await witness.addCheckpoint(`old 1\n${Buffer.alloc(32).toString("base64")}\n\n${pub.checkpoint().note}`)).status).toBe(422);
    expect((await witness.addCheckpoint("garbage")).status).toBe(400);
  });
});

describe("buyer checks the merchant's witnessed log before paying (mock chain)", () => {
  it("pays while the log grows consistently, and refuses when shown a rewritten history", async () => {
    const { buildMockScenario } = await import("../demo/scenario.js");
    const s = await buildMockScenario({ witness: true });
    try {
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "milk", qty: 1 }])).status).toBe("paid");
      expect(s.shopLog!.latest!.witnessed).toBe(true);
      // FreshMart starts serving a checkpoint of a different history (same log key, no witness would sign it).
      const forked = new AuditLedger();
      forked.append({ type: "request", actor: "x", data: { rewritten: true } });
      const liar = new LogPublisher(s.shopLog!.origin, generateHolderKey().privateKey, forked);
      s.shopLog!.latest = { ...s.shopLog!.latest!, note: liar.checkpoint().note };
      const r = await s.kit.purchase(s.shopUrl, [{ sku: "eggs", qty: 1 }]);
      expect(r.status).toBe("denied");
      expect((r as { reasons: string[] }).reasons).toEqual(expect.arrayContaining(["log_unwitnessed", "log_split_view"]));
    } finally {
      s.close();
    }
  }, 20_000); // several purchases and witness rounds: slow when the whole suite runs in parallel
});

describe("the agent's own log is witnessed too", () => {
  it("publishes a cosigned checkpoint of Kit's ledger after a payment", async () => {
    const { buildMockScenario } = await import("../demo/scenario.js");
    const s = await buildMockScenario({ witness: true });
    try {
      expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
      await s.kit.publishLog();
      expect(s.kitLog!.latest).toMatchObject({ witnessed: true });
      expect(s.kitLog!.latest!.checkpoint.size).toBe(s.kitLedger.all.length);
    } finally {
      s.close();
    }
  });
});
