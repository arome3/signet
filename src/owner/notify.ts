/**
 * Phone notifications for the owner, through their own Telegram bot: an approval waiting, or the agent's
 * wallet running low. The message links to the owner page, where the approval is answered in the wallet
 * (Telegram never approves anything). Sending is best effort: a failed notification never blocks the agent
 * or the approval, which still waits on the page.
 *
 * Setup: create a bot with @BotFather, put its token in SIGNET_TELEGRAM_BOT_TOKEN, send the bot any message,
 * then `npm run telegram:setup` prints the chat id for SIGNET_TELEGRAM_CHAT_ID.
 */
export interface OwnerNotice {
  text: string;
  /** A button under the message (e.g. "Open approval" -> the owner page). Telegram needs https. */
  link?: { label: string; url: string };
}

export type Notify = (n: OwnerNotice) => Promise<void>;

export function telegramNotifier(opts: { token: string; chatId: string; fetch?: typeof fetch; log?: (m: string) => void }): Notify {
  const f = opts.fetch ?? fetch;
  const log = opts.log ?? ((m: string) => console.error(m));
  return async (n) => {
    const body: Record<string, unknown> = { chat_id: opts.chatId, text: n.text, disable_web_page_preview: true };
    if (n.link && /^https:\/\//.test(n.link.url)) body.reply_markup = { inline_keyboard: [[{ text: n.link.label, url: n.link.url }]] };
    try {
      const r = await f(`https://api.telegram.org/bot${opts.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      // Never log the URL: it carries the bot token.
      if (!r.ok) log(`[signet] Telegram notification failed: HTTP ${r.status}`);
    } catch (e) {
      log(`[signet] Telegram notification failed: ${String((e as Error).name ?? "error")}`);
    }
  };
}

/** From the environment, or undefined when not configured. */
export function telegramFromEnv(env: NodeJS.ProcessEnv = process.env): Notify | undefined {
  const token = env.SIGNET_TELEGRAM_BOT_TOKEN, chatId = env.SIGNET_TELEGRAM_CHAT_ID;
  return token && chatId ? telegramNotifier({ token, chatId }) : undefined;
}
