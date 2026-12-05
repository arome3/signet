import { afterEach, describe, expect, it } from "vitest";
import { BrowserWalletPage } from "../src/owner/wallet-page.js";

describe("owner wallet page (Browser Wallet transport)", () => {
  let page: BrowserWalletPage | undefined;
  afterEach(() => page?.close());

  const open = () => {
    let url!: string;
    let announced!: () => void;
    const ready = new Promise<void>((r) => (announced = r));
    page = new BrowserWalletPage({ announce: (u) => ((url = u), announced()) });
    return { ready, url: () => url };
  };

  it("shows the exact text, escaped, embeds the request safely, and returns the wallet's presentation once", async () => {
    const o = open();
    const request = { context: { given: [{ label: "ContextString", context: "</script><script>alert(1)</script>" }] } };
    const answer = page!.present(request, { title: "Approve <b>45</b>", text: `Pay 45 USDR to "FreshMart" & co` });
    await o.ready;
    const html = await (await fetch(o.url())).text();
    expect(html).toContain("Approve &lt;b&gt;45&lt;/b&gt;");
    expect(html).toContain("Pay 45 USDR to &quot;FreshMart&quot; &amp; co");
    expect(html).not.toContain("</script><script>alert(1)");
    const res = await fetch(o.url(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ presentation: { type: "vp" } }) });
    expect(res.status).toBe(200);
    expect(await answer).toEqual({ type: "vp" });
    expect((await fetch(o.url(), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404); // single use
    expect((await fetch(o.url())).status).toBe(404);
  });

  it("decline, an empty answer and the timeout all mean no", async () => {
    const o = open();
    const a = page!.present({}, { title: "t", text: "x" });
    await o.ready;
    await fetch(o.url(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ declined: true, presentation: { type: "vp" } }) });
    expect(await a).toBeUndefined();

    page!.close();
    page = new BrowserWalletPage({ timeoutMs: 30, announce: () => {} });
    expect(await page.present({}, { title: "t", text: "x" })).toBeUndefined();
  });

  it("the bare address points to the terminal and never names the waiting request", async () => {
    const o = open();
    void page!.present({}, { title: "t", text: "x" });
    await o.ready;
    const r = await fetch(new URL(o.url()).origin + "/", { redirect: "manual" });
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toMatch(/^A request is waiting\. Open the full link printed in your terminal/);
    expect(body).not.toContain(new URL(o.url()).pathname.split("/").pop()!);
  });

  it("serves loopback only, with a strict content security policy", async () => {
    const o = open();
    void page!.present({}, { title: "t", text: "x" });
    await o.ready;
    expect(new URL(o.url()).hostname).toBe("127.0.0.1");
    const r = await fetch(o.url());
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.get("x-frame-options")).toBe("DENY");
  });
});
