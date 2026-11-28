import { v } from 'convex/values'
import { internal } from './_generated/api'
import { internalAction, internalQuery } from './_generated/server'
import { sendTelegram, telegramConfigured } from './integrations/telegram'
import { formatHealthReport, type HealthStats } from './model/health'

/**
 * Daily health report for the Stallo team, sent to Telegram every morning (crons.ts).
 * Run it now: npx convex run health:sendDaily   (add --prod for production)
 */

const DAY = 24 * 60 * 60 * 1000
/** Upper bound on rows read per table; far above today's volume. */
const MAX_ROWS = 5000
/** A customer message still pending after this long is stuck (the retry job runs every 2 minutes). */
const STUCK_MS = 10 * 60 * 1000

const PAID_OR_LATER = new Set(['paid', 'dispatched', 'delivered', 'delivery_failed', 'returned'])

export const stats = internalQuery({
  args: {},
  returns: v.any(),
  handler: async (ctx): Promise<HealthStats> => {
    const now = Date.now()
    const since = now - DAY
    const sellers = await ctx.db.query('sellers').take(MAX_ROWS)
    const linked = sellers.filter((s) => s.whatsappConnectedAt !== undefined)

    // Orders from the last week, so ones paid today but created earlier still count.
    const weekOrders = await ctx.db
      .query('orders')
      .withIndex('by_creation_time', (q) => q.gt('_creationTime', now - 7 * DAY))
      .take(MAX_ROWS)
    const paidToday = weekOrders.filter((o) => PAID_OR_LATER.has(o.status) && o.timeline.some((t) => t.status === 'paid' && t.at > since))

    const inbound = await ctx.db
      .query('inboundMessages')
      .withIndex('by_creation_time', (q) => q.gt('_creationTime', since))
      .take(MAX_ROWS)
    const outbound = await ctx.db
      .query('outboundMessages')
      .withIndex('by_creation_time', (q) => q.gt('_creationTime', since))
      .take(MAX_ROWS)
    const newAttention = await ctx.db
      .query('attentionItems')
      .withIndex('by_creation_time', (q) => q.gt('_creationTime', since))
      .take(MAX_ROWS)
    const openAttention = (await ctx.db.query('attentionItems').take(MAX_ROWS)).filter((a) => !a.resolved)
    const byType: Record<string, number> = {}
    for (const a of openAttention) byType[a.type] = (byType[a.type] ?? 0) + 1

    return {
      date: new Date(now).toLocaleDateString('en-GB', { timeZone: 'Africa/Accra', weekday: 'short', day: 'numeric', month: 'short' }),
      sellers: {
        total: sellers.length,
        new: sellers.filter((s) => s._creationTime > since).length,
        linked: linked.length,
        notLinked: sellers.filter((s) => s.whatsappConnectedAt === undefined).map((s) => s.businessName),
      },
      whatsappDrops: newAttention.filter((a) => a.type === 'whatsapp_disconnected').length,
      orders: {
        created: weekOrders.filter((o) => o._creationTime > since && o.status !== 'draft').length,
        paid: paidToday.length,
        paidPesewas: paidToday.reduce((sum, o) => sum + o.totalPesewas, 0),
        feePesewas: paidToday.reduce((sum, o) => sum + o.feePesewas, 0),
        unpaidOver24h: weekOrders.filter((o) => o.status === 'awaiting_payment' && o._creationTime < since).length,
      },
      messages: {
        inbound: inbound.length,
        inboundFailed: inbound.filter((m) => m.status === 'failed').length,
        inboundStuck: inbound.filter((m) => m.status === 'pending' && m.receivedAt < now - STUCK_MS).length,
        outboundFailed: outbound.filter((m) => m.status === 'failed').length,
        sms: outbound.filter((m) => m.via === 'sms' && m.status === 'done').length,
      },
      attention: { open: openAttention.length, byType },
    }
  },
})

/** Cron: sends the report to the team's Telegram chat. Does nothing until Telegram is set up. */
export const sendDaily = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    if (!telegramConfigured()) {
      console.warn('Health report not sent: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in Convex env.')
      return null
    }
    const stats: HealthStats = await ctx.runQuery(internal.health.stats, {})
    await sendTelegram(formatHealthReport(stats))
    return null
  },
})
