/**
 * Telegram Bot API, for messages to the Stallo team (not to sellers or customers). Server-side only.
 *
 * Env (Convex):
 *   TELEGRAM_BOT_TOKEN   from @BotFather
 *   TELEGRAM_CHAT_ID     the chat (or group) the bot posts to
 */

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)
}

/** Sends plain text (no formatting, so nothing needs escaping). Throws with Telegram's reason. */
export async function sendTelegram(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required')
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4096), disable_web_page_preview: true }),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { description?: string }
    // Never include the URL: it contains the bot token.
    throw new Error(`Telegram: ${body.description ?? `HTTP ${response.status}`}`)
  }
}
