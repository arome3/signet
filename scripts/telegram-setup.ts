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
  await telegramNotifier({ token, chatId })({ text: "Signet is connected. Your agent's approval requests and low-wallet warnings will arrive here.", link: process.env.OWNER_PAGE_URL ? { label: "Open owner page", url: process.env.OWNER_PAGE_URL } : undefined });
  console.log("Test message sent. Check your phone.");
} else {
  const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`).then((x) => x.json()).catch(() => undefined);
  if (!r?.ok) {
    console.error(r ? "Telegram refused the token: check SIGNET_TELEGRAM_BOT_TOKEN (from @BotFather)." : "Could not reach Telegram.");
    process.exit(1);
  }
  // Anyone can message a bot: take only the latest private chat, and show whose it is so the owner can check.
  const last = ((r.result ?? []) as any[]).map((u) => u.message?.chat).filter((c) => c?.type === "private").pop();
  if (!last) console.log("No messages yet. Send your bot any message in Telegram, then run this again.");
  else {
    const who = [last.first_name, last.last_name, last.username && `(@${last.username})`].filter(Boolean).join(" ");
    console.log(`The latest message came from ${who}. If that is you, put this in .env:\nSIGNET_TELEGRAM_CHAT_ID=${last.id}`);
    console.log("If it is not you, someone else messaged your bot: send it a message yourself and run this again.");
  }
}
