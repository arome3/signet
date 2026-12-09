import { describe, expect, it, vi } from "vitest";
import { telegramNotifier } from "../src/owner/notify.js";
import { OwnerConsole } from "../src/owner/console.js";

describe("phone notifications (Telegram)", () => {
  it("sends the text with an https button, and never puts the token in a log line", async () => {
    const f = vi.fn().mockResolvedValue(new Response("{}", { status: 401 }));
    const logs: string[] = [];
    await telegramNotifier({ token: "SECRET123", chatId: "42", fetch: f, log: (m) => logs.push(m) })({ text: "Moss needs you", link: { label: "Open approval", url: "https://owner.example" } });
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toContain("/botSECRET123/sendMessage");
    expect(JSON.parse(init.body)).toMatchObject({ chat_id: "42", text: "Moss needs you", reply_markup: { inline_keyboard: [[{ text: "Open approval", url: "https://owner.example" }]] } });
    expect(logs.join(" ")).not.toContain("SECRET123");
    // A plain-http link is dropped (Telegram refuses it), the message still goes.
    await telegramNotifier({ token: "t", chatId: "42", fetch: f })({ text: "x", link: { label: "Open", url: "http://127.0.0.1:4040" } });
    expect(JSON.parse(f.mock.calls[1]![1].body).reply_markup).toBeUndefined();
  });

  it("a failing phone never blocks the approval", async () => {
    const notify = vi.fn().mockRejectedValue(new Error("offline"));
    const c = new OwnerConsole({ agentName: "Moss", decimals: 6 } as any, { notify, pageUrl: "https://owner.example" });
    const answer = c.confirm({ title: "Approve", text: "x", card: { kind: "payment", summary: "eggs", merchant: "FreshMart", amount: 22400000n, asset: "EUDemo", reasons: ["per_payment_limit_exceeded"] } as any });
    await new Promise((r) => setTimeout(r, 0));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].text).toMatch(/^Moss asks you: FreshMart, 22\.40 EUDemo\. It is over your one-payment limit\. Approve or decline on your owner page, in the Concordium Browser Wallet \(on your computer\) by \d\d:\d\d UTC\. No answer means no\.$/);
    const pending = (c as any).pending as Map<string, any>;
    expect(pending.size).toBe(1);
    [...pending.values()][0].done({ approved: true });
    await expect(answer).resolves.toBe(true);
  });
});
