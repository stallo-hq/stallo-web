import { describe, expect, it, vi } from 'vitest'
import { mockFetch, seller, setup } from '../test/convexTest'
import { api, internal } from './_generated/api'
import { formatHealthReport, type HealthStats } from './model/health'

const HOUR = 60 * 60 * 1000

describe('daily health report', () => {
  it('counts sellers, orders, messages and open problems', async () => {
    const t = setup()
    const ama = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await seller(t, '+233551234567', 'Kofi Foods')
    const amaId = (await ama.query(api.sellers.mine, {}))!._id
    const now = Date.now()
    await t.run(async (ctx) => {
      await ctx.db.patch(amaId, { whatsappConnectedAt: now - 48 * HOUR })
      const customerId = await ctx.db.insert('customers', { sellerId: amaId, phone: '+233201112222' })
      const productId = await ctx.db.insert('products', { sellerId: amaId, name: 'Waakye', pricePesewas: 5000, stock: 9, active: true })
      const items = [{ productId, name: 'Waakye', unitPricePesewas: 5000, qty: 1 }]
      const order = { sellerId: amaId, customerId, items, subtotalPesewas: 5000, feePesewas: 75, totalPesewas: 5000, createdAt: now }
      await ctx.db.insert('orders', { ...order, status: 'paid', paymentStatus: 'paid', timeline: [{ status: 'paid', at: now }] })
      await ctx.db.insert('orders', { ...order, status: 'awaiting_payment', paymentStatus: 'pending', timeline: [] })
      await ctx.db.insert('inboundMessages', { whatsappMessageId: 'A', sellerId: amaId, raw: {}, status: 'done', attempts: 1, receivedAt: now })
      await ctx.db.insert('inboundMessages', { whatsappMessageId: 'B', sellerId: amaId, raw: {}, status: 'pending', attempts: 0, receivedAt: now - HOUR })
      await ctx.db.insert('outboundMessages', { sellerId: amaId, recipient: '+233201112222', via: 'sms', status: 'done', createdAt: now })
      await ctx.db.insert('outboundMessages', { sellerId: amaId, recipient: '+233201112222', status: 'failed', error: 'SMS: HTTP 503', createdAt: now })
      await ctx.db.insert('attentionItems', { sellerId: amaId, type: 'whatsapp_disconnected', summary: 'x', resolved: false, createdAt: now })
      await ctx.db.insert('attentionItems', { sellerId: amaId, type: 'low_confidence', summary: 'y', resolved: true, createdAt: now })
    })

    const stats = (await t.query(internal.health.stats, {})) as HealthStats
    expect(stats.sellers).toEqual({ total: 2, new: 2, linked: 1, notLinked: ['Kofi Foods'] })
    expect(stats.orders).toEqual({ created: 2, paid: 1, paidPesewas: 5000, feePesewas: 75, unpaidOver24h: 0 })
    expect(stats.messages).toEqual({ inbound: 2, inboundFailed: 0, inboundStuck: 1, outboundFailed: 1, sms: 1 })
    expect(stats.whatsappDrops).toBe(1)
    expect(stats.attention).toEqual({ open: 1, byType: { whatsapp_disconnected: 1 } })

    const text = formatHealthReport(stats)
    expect(text).toContain('Needs a look:')
    expect(text).toContain('1 customer message is stuck waiting.')
    expect(text).toContain('GH₵ 50.00 paid, GH₵ 0.75 Stallo fees')
    expect(text).toContain('Not linked: Kofi Foods')
  })

  it('says so plainly when nothing is wrong, and warns when no one is linked', () => {
    const quiet: HealthStats = {
      date: 'Sat 28 Nov',
      sellers: { total: 1, new: 0, linked: 1, notLinked: [] },
      whatsappDrops: 0,
      orders: { created: 0, paid: 0, paidPesewas: 0, feePesewas: 0, unpaidOver24h: 0 },
      messages: { inbound: 0, inboundFailed: 0, inboundStuck: 0, outboundFailed: 0, sms: 0 },
      attention: { open: 0, byType: {} },
    }
    expect(formatHealthReport(quiet)).toContain('Nothing needs a look.')
    const attention = (byType: Record<string, number>) => formatHealthReport({ ...quiet, attention: { open: 1, byType } })
    expect(attention({ message_failed: 1 })).toContain('- 1 message not sent')
    expect(attention({ message_failed: 2 })).toContain('- 2 messages not sent')
    expect(formatHealthReport({ ...quiet, sellers: { ...quiet.sellers, linked: 0 } })).toContain('No seller has WhatsApp linked')
  })

  it('posts to the team’s Telegram chat, and does nothing until Telegram is set up', async () => {
    const t = setup()
    const calls = mockFetch({ 'api.telegram.org/': () => ({ ok: true }) })
    await t.action(internal.health.sendDaily, {})
    expect(calls).toHaveLength(0)

    vi.stubEnv('TELEGRAM_BOT_TOKEN', '123:secret')
    vi.stubEnv('TELEGRAM_CHAT_ID', '42')
    await t.action(internal.health.sendDaily, {})
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.telegram.org/bot123:secret/sendMessage')
    expect(calls[0].body).toMatchObject({ chat_id: '42', text: expect.stringContaining('Stallo daily health') })
  })

  it('never puts the bot token in an error', async () => {
    const t = setup()
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '123:secret')
    vi.stubEnv('TELEGRAM_CHAT_ID', '42')
    mockFetch({ 'api.telegram.org/': () => new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 }) })
    const error = await t.action(internal.health.sendDaily, {}).catch((e: Error) => e)
    expect(String(error)).toContain('chat not found')
    expect(String(error)).not.toContain('secret')
  })
})
