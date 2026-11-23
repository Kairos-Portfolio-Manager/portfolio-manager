// Minimal Telegram Bot API client — mirrors third-serve-agent/lib/telegram.js
// Requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env

async function call(method, body) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  return data.result;
}

export function sendMessage(text) {
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!chatId) throw new Error("TELEGRAM_CHAT_ID not set");
  return call("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true });
}

/**
 * Send a file (e.g. the weekly Mandate Review spreadsheet) to the configured chat.
 * @param {{ filename: string, data: Buffer|Uint8Array, caption?: string, mimeType?: string }} file
 */
export function sendDocument({ filename, data, caption = "", mimeType = "application/octet-stream" }) {
  return sendFile("sendDocument", "document", { filename, data, caption, mimeType });
}

/** Send an image (e.g. the weekly Mandate Review weight chart) to the configured chat. */
export function sendPhoto({ filename = "chart.png", data, caption = "" }) {
  return sendFile("sendPhoto", "photo", { filename, data, caption, mimeType: "image/png" });
}

async function sendFile(method, field, { filename, data, caption, mimeType }) {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!chatId) throw new Error("TELEGRAM_CHAT_ID not set");
  const form = new FormData();
  form.set("chat_id", chatId);
  if (caption) form.set("caption", caption.slice(0, 1024));
  form.set(field, new Blob([data], { type: mimeType }), filename);
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
  const body = await res.json();
  if (!body.ok) throw new Error(`Telegram ${method} failed: ${body.description || res.status}`);
  return body.result;
}
