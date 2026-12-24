import type { AppConfig } from "../config/env.js";
import type { FeedbackRecord } from "./feedbackService.js";

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface TelegramAttachment {
  kind: "image" | "video";
  mime: string;
  name: string;
  dataBase64: string;
}

/** Null when the owner has not configured Telegram. */
export function telegramConfig(config: AppConfig): TelegramConfig | null {
  const botToken = config.TELEGRAM_BOT_TOKEN;
  const chatId = config.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return null;
  return { botToken, chatId };
}

const API = "https://api.telegram.org";

async function call(
  cfg: TelegramConfig,
  method: string,
  init: RequestInit,
): Promise<boolean> {
  try {
    const res = await fetch(`${API}/bot${cfg.botToken}/${method}`, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean };
    return body.ok === true;
  } catch {
    // Never log the URL: it contains the bot token.
    return false;
  }
}

export async function sendTelegramMessage(
  cfg: TelegramConfig,
  text: string,
): Promise<boolean> {
  return call(cfg, "sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: cfg.chatId,
      text: text.slice(0, 4096),
      disable_web_page_preview: true,
    }),
  });
}

export async function sendTelegramMedia(
  cfg: TelegramConfig,
  a: TelegramAttachment,
  caption?: string,
): Promise<boolean> {
  const bytes = Buffer.from(a.dataBase64, "base64");
  if (bytes.length === 0) return false;
  const form = new FormData();
  form.append("chat_id", cfg.chatId);
  if (caption) form.append("caption", caption.slice(0, 1024));
  const blob = new Blob([new Uint8Array(bytes)], { type: a.mime });
  form.append(a.kind === "video" ? "video" : "photo", blob, a.name);
  return call(cfg, a.kind === "video" ? "sendVideo" : "sendPhoto", {
    method: "POST",
    body: form,
  });
}

/** Sends 2+ images as one album (single message, caption on the first). */
export async function sendTelegramMediaGroup(
  cfg: TelegramConfig,
  images: TelegramAttachment[],
  caption?: string,
): Promise<boolean> {
  if (images.length < 2) return false;
  const form = new FormData();
  form.append("chat_id", cfg.chatId);
  form.append(
    "media",
    JSON.stringify(
      images.map((_, i) => ({
        type: "photo",
        media: `attach://file${i}`,
        ...(i === 0 && caption ? { caption: caption.slice(0, 1024) } : {}),
      })),
    ),
  );
  images.forEach((a, i) => {
    const bytes = Buffer.from(a.dataBase64, "base64");
    form.append(`file${i}`, new Blob([new Uint8Array(bytes)], { type: a.mime }), a.name);
  });
  return call(cfg, "sendMediaGroup", { method: "POST", body: form });
}

/** Best effort: a Telegram outage must never fail the feedback submission. */
export async function notifyFeedbackTelegram(
  cfg: TelegramConfig,
  record: FeedbackRecord,
  attachments: TelegramAttachment[],
): Promise<{ message: boolean; media: number }> {
  const lines = [
    `📩 بلاغ جديد — ${record.referenceId}`,
    `النوع: ${record.type} / ${record.category}`,
    record.title ? `العنوان: ${record.title}` : "",
    `الإصدار: ${record.appVersion}`,
    `المستخدم: ${record.uid}`,
    `💬 للرد عليه: https://alfurkan-backend.vercel.app/admin.html#chat=${record.uid}`,
    "",
    record.message.slice(0, 1500),
  ].filter((l) => l !== "");
  // This runs inside the HTTP request (30s function limit). Each Telegram
  // call has its own timeout, so an overall deadline keeps a slow Telegram
  // from timing out a request whose feedback is already persisted.
  const deadline = Date.now() + 15_000;
  const timeLeft = () => Date.now() < deadline;
  const message = await sendTelegramMessage(cfg, lines.join("\n"));
  let media = 0;
  const images = attachments.filter((a) => a.kind === "image").slice(0, 3);
  const videos = attachments.filter((a) => a.kind === "video").slice(0, 3);
  if (images.length > 1 && timeLeft()) {
    if (await sendTelegramMediaGroup(cfg, images, record.referenceId)) {
      media += images.length;
    } else {
      // Album failed: fall back to individual sends so nothing is lost.
      for (const a of images) {
        if (!timeLeft()) break;
        if (await sendTelegramMedia(cfg, a, record.referenceId)) media++;
      }
    }
  } else {
    for (const a of images) {
      if (!timeLeft()) break;
      if (await sendTelegramMedia(cfg, a, record.referenceId)) media++;
    }
  }
  for (const a of videos) {
    if (!timeLeft()) break;
    if (await sendTelegramMedia(cfg, a, record.referenceId)) media++;
  }
  return { message, media };
}
