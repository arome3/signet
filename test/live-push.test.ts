import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, type Scenario } from "../demo/scenario.js";
import { OwnerConsole } from "../src/owner/console.js";

describe("owner page live push (SSE)", () => {
  let s: Scenario | undefined;
  afterEach(() => s?.close());

  it("nudges the page when the ledger changes, without a chain read per nudge", async () => {
    s = await buildMockScenario();
    const sc = s;
    const page = new OwnerConsole({ agentName: "Moss", network: "test", decimals: 6, mandate: sc.signedMandate, ledger: () => sc.kitLedger, credentialStatus: async () => "none" });
    const base = await page.start(0);
    const ctrl = new AbortController();
    const r = await fetch(new URL("/api/events", base), { signal: ctrl.signal });
    expect(r.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let got = "";
    const until = async (re: RegExp) => {
      const end = Date.now() + 5000;
      while (!re.test(got) && Date.now() < end) got += dec.decode((await reader.read()).value ?? new Uint8Array());
      return re.test(got);
    };
    expect(await until(/retry: 3000/)).toBe(true);
    expect(got).not.toMatch(/event: change/);
    expect((await s.kit.purchase(s.shopUrl, [{ sku: "bread", qty: 1 }])).status).toBe("paid");
    expect(await until(/event: change/)).toBe(true);
    ctrl.abort();
    page.close();
  });
});
