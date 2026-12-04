import { afterEach, describe, expect, it } from "vitest";
import { buildMockScenario, USDR, type Scenario } from "../demo/scenario.js";
import { H } from "../src/core/protocol.js";

/**
 * The drop-in paywall: an existing route (here GET /forecast) gets every Signet check with one line,
 * app.get("/forecast", signet.paywall("forecast"), handler). The handler itself is unchanged.
 */
const WEATHER = {
  key: "weather",
  name: "WeatherAPI",
  domain: "weather.example",
  catalog: [{ sku: "forecast", name: "Seven-day forecast, one call", unitPrice: USDR(0.02), category: "data", access: true }],
  routes: (app: any) => app.get("/forecast", app.paywall("forecast"), (_req: any, res: any) => res.json({ city: "Lagos", days: 7 })),
};

describe("drop-in paywall for an existing route", () => {
  let s: Scenario;
  afterEach(() => s?.close());

  it("402 without payment, then one call per unit bought, then refused", async () => {
    s = await buildMockScenario({ extraShops: [WEATHER] });
    const url = s.extra.weather.url;
    const r402 = await fetch(`${url}/forecast`);
    expect(r402.status).toBe(402);
    expect(await r402.json()).toMatchObject({ x402Version: 2, extensions: { signet: { discovery: "/.well-known/signet", order: { lines: [{ sku: "forecast", qty: 1 }] } } } });

    const o = await s.kit.purchase(url, [{ sku: "forecast", qty: 2 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    const call = () => s.kit.paidFetch(o.receipt.orderId, `${url}/forecast`) as Promise<Response>;
    const a = await call();
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual({ city: "Lagos", days: 7 });
    expect((await call()).status).toBe(200);
    const c = await call();
    expect(c.status).toBe(403);
    expect((await c.json()).reasons).toEqual(["access_used_up:2"]);
  });

  it("fails closed: a stolen order id without the secret, a wrong secret, a URL on another host", async () => {
    s = await buildMockScenario({ extraShops: [WEATHER] });
    const url = s.extra.weather.url;
    const o = await s.kit.purchase(url, [{ sku: "forecast", qty: 1 }]);
    if (o.status !== "paid") throw new Error(JSON.stringify(o));
    const id = o.receipt.orderId;
    expect((await fetch(`${url}/forecast`, { headers: { [H.order]: id } })).status).toBe(402);
    const wrong = await fetch(`${url}/forecast`, { headers: { [H.order]: id, [H.session]: "ab".repeat(32) } });
    expect(wrong.status).toBe(403);
    expect((await wrong.json()).reasons).toEqual(["access_secret_wrong"]);
    expect(await s.kit.paidFetch(id, "https://elsewhere.example/forecast")).toEqual({ ok: false, reasons: ["url_not_merchant"] });
    expect((await s.kit.paidFetch("ord_unknown", `${url}/forecast`)) as unknown).toEqual({ ok: false, reasons: ["no_session"] });
  });
});
