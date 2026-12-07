/**
 * Connects the owner's phone: finds the chat id of the owner's Telegram bot and sends a test message.
 *
 *   1. In Telegram, message @BotFather: /newbot, pick a name. Put the token it gives in .env as
 *      SIGNET_TELEGRAM_BOT_TOKEN (never commit it).
 *   2. Send your new bot any message ("hi").
 *   3. npm run telegram:setup   -> prints the chat id; put it in .env as SIGNET_TELEGRAM_CHAT_ID.
 *   4. npm run telegram:setup   -> again, now sends a test message to your phone.
 *
 * The token is never printed.
 */
import { existsSync } from "node:fs";
import { telegramNotifier } from "../src/owner/notify.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const token = process.env.SIGNET_TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("Set SIGNET_TELEGRAM_BOT_TOKEN in .env first (from @BotFather).");
  process.exit(1);
}
const chatId = process.env.SIGNET_TELEGRAM_CHAT_ID;
if (chatId) {
  await telegramNotifier({ token, chatId })({ text: "Signet is connected. Approvals for your agent will arrive here.", link: process.env.OWNER_PAGE_URL ? { label: "Open owner page", url: process.env.OWNER_PAGE_URL } : undefined });
  console.log("Test message sent. Check your phone.");
} else {
  const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`).then((x) => x.json()).catch(() => undefined);
  const chats = new Map<string, string>();
  for (const u of (r?.result ?? []) as any[]) {
    const c = u.message?.chat;
    if (c?.type === "private") chats.set(String(c.id), [c.first_name, c.username && `@${c.username}`].filter(Boolean).join(" "));
  }
  if (!chats.size) console.log("No messages yet. Send your bot any message in Telegram, then run this again.");
  for (const [id, who] of chats) console.log(`Chat with ${who}: SIGNET_TELEGRAM_CHAT_ID=${id}`);
}
