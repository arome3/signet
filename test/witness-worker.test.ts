import { describe, expect, it } from "vitest";
import { generateHolderKey } from "../src/core/credential.js";
import { AuditLedger } from "../src/core/ledger.js";
import { parseNote, verifyCosignature } from "../src/core/tlog.js";
import { LogPublisher, parseWitnessLogs } from "../src/core/witness.js";
import worker, { WitnessObject, type Env, type ObjectState } from "../src/witness/worker.js";

/** A Durable Object's storage, in memory; shared between instances to stand for a restart. */
function memoryState(): ObjectState & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return { data, storage: { get: async <T>(k: string) => data.get(k) as T | undefined, put: async <T>(k: string, v: T) => void data.set(k, v) } };
}

const ORIGIN = "freshmart.example/signet-log";
const BASE = "https://witness.example";

function setup() {
  const logKey = generateHolderKey();
  const witnessKey = generateHolderKey();
  const ledger = new AuditLedger();
  const pub = new LogPublisher(ORIGIN, logKey.privateKey, ledger);
  const env: Env = {
    WITNESS: undefined as never,
    WITNESS_NAME: "witness.example",
    WITNESS_KEY: witnessKey.privateKey,
    WITNESS_LOGS: `${ORIGIN}=${pub.vkey}`,
  };
  const state = memoryState();
  // The Worker routes every request to one object; a new WitnessObject over the same storage is a restart.
  let obj = new WitnessObject(state, env);
  env.WITNESS = { idFromName: () => "witness", get: () => ({ fetch: async (r: Request) => obj.fetch(r) }) };
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(BASE + path, init), env);
  const send = async (body: string) => {
    const r = await call("/add-checkpoint", { method: "POST", body });
    return { status: r.status, body: await r.text(), contentType: r.headers.get("content-type") ?? undefined };
  };
  return { ledger, pub, env, state, call, send, restart: () => (obj = new WitnessObject(state, env)) };
}

describe("hosted witness (Cloudflare Worker + Durable Object)", () => {
  it("cosigns FreshMart's checkpoints, keeps its state across a restart, and its vkey verifies them", async () => {
    const t = setup();
    const home = await t.call("/");
    const [name, wvkey] = (await home.text()).trim().split("\n");
    expect(name).toBe("witness.example");
    expect(wvkey).toMatch(/^witness\.example\+[0-9a-f]{8}\+/);

    t.ledger.append({ type: "request", actor: "Kit", data: { n: 1 } });
    const first = await t.pub.publish(t.send);
    expect(first.witnessed).toBe(true);
    expect(verifyCosignature(parseNote(first.note), wvkey)).toBeGreaterThan(0);
    expect(t.state.data.get(`log:${ORIGIN}`)).toMatchObject({ size: 1 });

    t.restart();
    t.ledger.append({ type: "payment_settled", actor: "Kit", data: { amount: "1" } });
    t.ledger.append({ type: "delivery", actor: "Kit", data: {} });
    const second = await t.pub.publish(t.send);
    expect(second.witnessed).toBe(true);
    expect(verifyCosignature(parseNote(second.note), wvkey)).toBeGreaterThan(0);
    expect(t.state.data.get(`log:${ORIGIN}`)).toMatchObject({ size: 3 });
  });

  it("a new publisher that does not know the witness's size learns it (409) and still gets cosigned", async () => {
    const t = setup();
    t.ledger.append({ type: "request", actor: "Kit", data: { n: 1 } });
    await t.pub.publish(t.send);
    t.ledger.append({ type: "delivery", actor: "Kit", data: {} });
    const fresh = new LogPublisher(ORIGIN, (t.pub as unknown as { seedHex: string }).seedHex, t.ledger);
    expect((await fresh.publish(t.send)).witnessed).toBe(true);
  });

  it("refuses a forked history, unknown logs, wrong methods and oversized bodies", async () => {
    const t = setup();
    t.ledger.append({ type: "request", actor: "Kit", data: { n: 1 } });
    t.ledger.append({ type: "payment_rejected", actor: "Kit", data: {} });
    await t.pub.publish(t.send);
    const forked = new AuditLedger();
    forked.append({ type: "request", actor: "Kit", data: { n: 1 } });
    forked.append({ type: "payment_settled", actor: "Kit", data: { amount: "9" } });
    forked.append({ type: "delivery", actor: "Kit", data: {} });
    const liar = new LogPublisher(ORIGIN, (t.pub as unknown as { seedHex: string }).seedHex, forked);
    expect((await liar.publish(t.send)).witnessed).toBe(false);
    expect(t.state.data.get(`log:${ORIGIN}`)).toMatchObject({ size: 2 });

    const other = new LogPublisher("other.example/log", generateHolderKey().privateKey, forked);
    const { note } = other.checkpoint();
    expect((await t.call("/add-checkpoint", { method: "POST", body: `old 0\n\n${note}` })).status).toBe(404);
    expect((await t.call("/add-checkpoint")).status).toBe(405);
    expect((await t.call("/elsewhere")).status).toBe(404);
    const big = await t.call("/add-checkpoint", { method: "POST", body: "x".repeat(70 * 1024), headers: { "content-length": String(70 * 1024) } });
    expect(big.status).toBe(413);
  });

  it("fails closed without a key or logs: nothing is cosigned", async () => {
    for (const bad of [{ WITNESS_KEY: undefined }, { WITNESS_KEY: "zz" }, { WITNESS_LOGS: "" }, { WITNESS_NAME: undefined }]) {
      const t = setup();
      const env = { ...t.env, ...bad };
      const obj = new WitnessObject(memoryState(), env);
      const r = await obj.fetch(new Request(BASE + "/add-checkpoint", { method: "POST", body: "old 0\n\n" }));
      expect(r.status).toBe(503);
      expect(await r.text()).not.toMatch(/[0-9a-f]{64}/);
    }
  });

  it("parses WITNESS_LOGS and rejects malformed entries", () => {
    expect([...parseWitnessLogs("a/log=a/log+0011aabb+KEY=, b/log=b/log+22+K2")]).toEqual([
      ["a/log", "a/log+0011aabb+KEY="],
      ["b/log", "b/log+22+K2"],
    ]);
    expect(parseWitnessLogs(undefined).size).toBe(0);
    expect(() => parseWitnessLogs("no-equals")).toThrow();
    expect(() => parseWitnessLogs("=vkey")).toThrow();
  });
});
