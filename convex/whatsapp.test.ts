import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claudeAnswer, mockFetch, seller, setup, type T } from '../test/convexTest'
import { WEBHOOK_SECRET, evolutionAuth, textUpsert } from '../test/evolution'
import { api, internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { HOURLY_LIMIT_NEW, NOT_LINKED, failedMessageSummary, retryDelay, typingMs } from './outbound'

/**
 * The safety rules around the seller's linked WhatsApp (ADR 0002): inbound only,
 * human takeover, seen → typing → send, hourly limits, and the QR session guard.
 */

const INSTANCE = 'stallo-rules01'
const EVOLUTION = 'evolution.test'
const CUSTOMER_WA = '233201112222'
const CUSTOMER = '+233201112222'
const HOUR = 60 * 60 * 1000

const settle = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers)

async function webhook(t: T, payload: unknown) {
  return t.fetch('/evolution/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: await evolutionAuth() },
    body: JSON.stringify(payload),
  })
}

function fakes(extra: Parameters<typeof mockFetch>[0] = {}) {
  let n = 0
  return mockFetch({
    [`${EVOLUTION}/message/sendText/`]: () => ({ key: { id: `OUT${++n}`, fromMe: true } }),
    [`${EVOLUTION}/chat/markMessageAsRead/`]: () => ({ read: 'success' }),
    'sms.sasusync.com/api/v1/send': () => ({ success: true }),
    'api.anthropic.com/v1/messages': () =>
      claudeAnswer({ intent: 'greeting', items: null, address: null, customer_name: null, recipient_name: null, recipient_phone: null, outside_delivery_area: null, pay_with: null, unmatched: [], reply: null, needs_business: null, paid_order_request: null, confidence: 0.95 }),
    ...extra,
  })
}

/** A seller whose phone was linked `linkedAgo` ms ago. */
async function linkedSeller(t: T, linkedAgo = 30 * 24 * HOUR) {
  const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
  const sellerId = (await as.query(api.sellers.mine, {}))!._id
  await t.run(async (ctx) => {
    await ctx.db.patch(sellerId, { whatsappInstance: INSTANCE, whatsappConnectedAt: Date.now() - linkedAgo })
    await ctx.db.insert('whatsappSessions', { sellerId, instance: INSTANCE, state: 'open', startedAt: Date.now() })
  })
  return { as, sellerId }
}

/** The customer wrote to the seller (opens the inbound-only rule for them). */
function customerWrote(t: T, sellerId: Id<'sellers'>, from = CUSTOMER, id = `IN${Math.random()}`) {
  return t.run((ctx) =>
    ctx.db.insert('inboundMessages', {
      whatsappMessageId: id,
      sellerId,
      instance: INSTANCE,
      from,
      raw: { id, from: from.slice(1), jid: `${from.slice(1)}@s.whatsapp.net`, type: 'text', text: { body: 'Hi' } },
      status: 'done',
      attempts: 1,
      receivedAt: Date.now(),
    }),
  )
}

function queue(t: T, sellerId: Id<'sellers'>, text: string, extra: { smsFallback?: boolean; to?: string } = {}) {
  return t.run((ctx) =>
    ctx.db.insert('outboundMessages', {
      sellerId,
      channel: 'seller',
      recipient: extra.to ?? CUSTOMER,
      text,
      ...(extra.smsFallback ? { smsFallback: true } : {}),
      status: 'pending',
      attempts: 0,
      createdAt: Date.now(),
    }),
  )
}

const message = (t: T, id: Id<'outboundMessages'>) => t.run(async (ctx) => (await ctx.db.get(id))!)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('EVOLUTION_API_URL', `https://${EVOLUTION}`)
  vi.stubEnv('EVOLUTION_API_KEY', 'evolution-key')
  vi.stubEnv('EVOLUTION_WEBHOOK_SECRET', WEBHOOK_SECRET)
  vi.stubEnv('CONVEX_SITE_URL', 'https://stallo-test.convex.site')
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('seen, typing, send', () => {
  it('marks the customer’s message read, then sends with a short typing pause', async () => {
    const t = setup()
    const calls = fakes()
    await linkedSeller(t)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Hello', 'HELLO1'))
    await settle(t)

    const evolution = calls.filter((c) => c.url.includes(EVOLUTION))
    const read = evolution.findIndex((c) => c.url.includes('/chat/markMessageAsRead/'))
    const send = evolution.findIndex((c) => c.url.includes('/message/sendText/'))
    expect(read).toBeGreaterThanOrEqual(0)
    expect(send).toBeGreaterThan(read)
    expect(evolution[read].body).toEqual({ readMessages: [{ remoteJid: `${CUSTOMER_WA}@s.whatsapp.net`, fromMe: false, id: 'HELLO1' }] })
    const body = evolution[send].body as { number: string; text: string; delay: number }
    expect(body.number).toBe(CUSTOMER_WA)
    expect(body.delay).toBeGreaterThanOrEqual(1200)
    expect(body.delay).toBeLessThanOrEqual(4300)
  })

  it('keeps the typing pause between 1.2 and 4.3 seconds whatever the length', () => {
    for (const text of ['ok', 'x'.repeat(100), 'x'.repeat(5000)]) {
      for (const r of [0, 0.5, 1]) {
        const ms = typingMs(text, r)
        expect(ms).toBeGreaterThanOrEqual(1200)
        expect(ms).toBeLessThanOrEqual(4300)
      }
    }
    expect(typingMs('x'.repeat(200), 0.5)).toBeGreaterThan(typingMs('ok', 0.5))
  })
})

describe('retries', () => {
  it('waits longer after each failure, about 3.5 minutes in all', () => {
    const waits = [1, 2, 3, 4].map((n) => retryDelay(n))
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThan(waits[i - 1])
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3 * 60 * 1000)
  })

  it('keeps a reply through a WhatsApp server restart instead of giving up in seconds', async () => {
    const t = setup()
    const { sellerId } = await linkedSeller(t)
    const id = await queue(t, sellerId, 'Your order is ready')
    const scheduled = () => t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect())
    for (let i = 1; i <= 4; i++) {
      await t.mutation(internal.outbound.markFailed, { id, error: 'HTTP 502', retry: true })
      expect((await message(t, id)).status).toBe('pending')
    }
    const last = (await scheduled()).at(-1)!
    expect(last.scheduledTime - Date.now()).toBeGreaterThanOrEqual(120_000)
    await t.mutation(internal.outbound.markFailed, { id, error: 'HTTP 502', retry: true })
    expect((await message(t, id)).status).not.toBe('pending')
    // The seller gets plain words and what to do; the technical error stays on the message.
    expect((await message(t, id)).error).toBe('HTTP 502')
    const [item] = await t.run((ctx) => ctx.db.query('attentionItems').collect())
    expect(item.summary).not.toMatch(/HTTP|502|Error/)
    expect(item.summary).toContain('reply to them yourself')
  })
})

describe('failed message summary', () => {
  it('never shows technical errors to the seller', () => {
    for (const error of ['HTTP 502', 'Error: Connection Closed', 'SMS: UNAVAILABLE', 'fetch failed']) {
      const text = failedMessageSummary('Kofi (+233201112222)', error, 'Hello, welcome to Ama’s Kitchen. What would you like to order today?')
      expect(text).not.toContain(error)
      expect(text).toContain('Kofi (+233201112222)')
      expect(text).toContain('“Hello, welcome to Ama’s Kitchen.')
    }
  })

  it('says when the reason is an unlinked WhatsApp', () => {
    expect(failedMessageSummary('+233201112222', NOT_LINKED, undefined)).toBe(
      'Stallo couldn’t reply to +233201112222 because your WhatsApp is unlinked. Reply to them yourself.',
    )
  })
})

describe('inbound only', () => {
  it('never starts a WhatsApp chat: without an SMS fallback the seller is told instead', async () => {
    const t = setup()
    const calls = fakes()
    const { sellerId } = await linkedSeller(t)
    const id = await queue(t, sellerId, 'Hello from Stallo')
    await t.action(internal.outbound.send, { id })
    await settle(t)
    expect(await message(t, id)).toMatchObject({ status: 'failed' })
    expect(calls.some((c) => c.url.includes('/message/sendText/'))).toBe(false)
    const items = await t.run((ctx) => ctx.db.query('attentionItems').collect())
    expect(items.some((i) => i.type === 'message_failed')).toBe(true)
  })

  it('sends messages that must arrive (delivery code) by SMS when the customer hasn’t written recently', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    const calls = fakes()
    const { sellerId } = await linkedSeller(t)
    await customerWrote(t, sellerId)
    vi.advanceTimersByTime(25 * HOUR)
    const id = await queue(t, sellerId, 'Your delivery code is 1234.', { smsFallback: true })
    await t.action(internal.outbound.send, { id })
    await settle(t)
    expect(await message(t, id)).toMatchObject({ status: 'done', via: 'sms' })
    expect(calls.some((c) => c.url.includes('/message/sendText/'))).toBe(false)
  })

  it('replies on WhatsApp within 24 hours of the customer’s message', async () => {
    const t = setup()
    fakes()
    const { sellerId } = await linkedSeller(t)
    await customerWrote(t, sellerId)
    vi.advanceTimersByTime(23 * HOUR)
    const id = await queue(t, sellerId, 'Your order is on the way.', { smsFallback: true })
    await t.action(internal.outbound.send, { id })
    await settle(t)
    expect(await message(t, id)).toMatchObject({ status: 'done', via: 'whatsapp', whatsappMessageId: expect.stringMatching(/^OUT/) })
  })
})

describe('hourly limit', () => {
  it('holds messages over 25 an hour for a newly linked phone, then sends them', async () => {
    const t = setup()
    const calls = fakes()
    const { sellerId } = await linkedSeller(t, 2 * 24 * HOUR)
    await customerWrote(t, sellerId)
    await t.run(async (ctx) => {
      for (let i = 0; i < HOURLY_LIMIT_NEW; i++) {
        await ctx.db.insert('outboundMessages', {
          sellerId,
          channel: 'seller',
          recipient: `+23320000${String(i).padStart(4, '0')}`,
          text: 'earlier',
          status: 'done',
          via: 'whatsapp',
          sentAt: Date.now() - 10 * 60 * 1000,
          createdAt: Date.now() - 10 * 60 * 1000,
        })
      }
    })
    const id = await queue(t, sellerId, 'One more')
    await t.action(internal.outbound.send, { id })
    const held = await message(t, id)
    expect(held.status).toBe('pending')
    expect(held.notBefore).toBeGreaterThan(Date.now() + 49 * 60 * 1000)
    expect(calls.some((c) => c.url.includes('/message/sendText/'))).toBe(false)

    await settle(t) // the held message goes once the hour has passed
    expect(await message(t, id)).toMatchObject({ status: 'done', via: 'whatsapp' })
  })

  it('allows 60 an hour once the link is a week old', async () => {
    const t = setup()
    fakes()
    const { sellerId } = await linkedSeller(t, 8 * 24 * HOUR)
    await customerWrote(t, sellerId)
    await t.run(async (ctx) => {
      for (let i = 0; i < 40; i++) {
        await ctx.db.insert('outboundMessages', { sellerId, channel: 'seller', recipient: '+233200000000', text: 'x', status: 'done', sentAt: Date.now() - 60_000, createdAt: Date.now() })
      }
    })
    const id = await queue(t, sellerId, 'Still fine')
    await t.action(internal.outbound.send, { id })
    await settle(t)
    expect((await message(t, id)).status).toBe('done')
  })
})

describe('one chat at a time', () => {
  it('sends messages to the same person in the order they were queued', async () => {
    const t = setup()
    const calls = fakes()
    const { sellerId } = await linkedSeller(t)
    await customerWrote(t, sellerId)
    const first = await queue(t, sellerId, 'First')
    const second = await queue(t, sellerId, 'Second')
    await t.action(internal.outbound.send, { id: second }) // the later one is tried first
    expect((await message(t, second)).status).toBe('pending')
    await t.action(internal.outbound.send, { id: first })
    await settle(t)
    const texts = calls.filter((c) => c.url.includes('/message/sendText/')).map((c) => (c.body as { text: string }).text)
    expect(texts).toEqual(['First', 'Second'])
  })
})

describe('human takeover', () => {
  it('doesn’t mistake Stallo’s own messages for the seller replying', async () => {
    const t = setup()
    fakes()
    const { sellerId } = await linkedSeller(t)
    await customerWrote(t, sellerId)
    const id = await queue(t, sellerId, 'Thanks, noted')
    await t.action(internal.outbound.send, { id })
    await settle(t)
    const sentId = (await message(t, id)).whatsappMessageId!
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Thanks, noted', sentId, true))
    const conversation = await t.run((ctx) => ctx.db.query('conversations').first())
    expect(conversation?.sellerActiveUntil).toBeUndefined()

    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'I will call you', 'TYPED1', true))
    const after = await t.run(async (ctx) => (await ctx.db.query('conversations').first())!)
    expect(after.sellerActiveUntil).toBeGreaterThan(Date.now() + 2.9 * HOUR)
  })
})

describe('linking WhatsApp by QR code', () => {
  function linkFakes() {
    return fakes({
      [`${EVOLUTION}/instance/create`]: () => ({ instance: { instanceName: 'x', status: 'connecting' }, qrcode: { base64: 'data:image/png;base64,QR1' } }),
      [`${EVOLUTION}/webhook/set/`]: () => ({}),
      [`${EVOLUTION}/instance/connectionState/`]: () => ({ instance: { state: 'close' } }),
      [`${EVOLUTION}/instance/connect/`]: () => ({ base64: 'data:image/png;base64,QR2', code: 'x', count: 2 }),
      [`${EVOLUTION}/instance/logout/`]: () => ({ status: 'SUCCESS' }),
      [`${EVOLUTION}/instance/delete/`]: () => ({ status: 'SUCCESS' }),
    })
  }

  it('shows a QR code, refuses a new one while it’s fresh, and links when the phone scans it', async () => {
    const t = setup()
    const calls = linkFakes()
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await as.action(api.whatsappConnect.start, {})

    const create = calls.find((c) => c.url.includes('/instance/create'))!
    const body = create.body as { instanceName: string; integration: string; webhook: { url: string; headers: Record<string, string>; events: string[] } }
    expect(body.integration).toBe('WHATSAPP-BAILEYS')
    expect(body.webhook.url).toBe('https://stallo-test.convex.site/evolution/webhook')
    expect(body.webhook.headers).toEqual({ jwt_key: WEBHOOK_SECRET })
    expect(body.webhook.events).toEqual(['MESSAGES_UPSERT', 'CONNECTION_UPDATE', 'QRCODE_UPDATED'])
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'connecting', qr: 'data:image/png;base64,QR1' })

    // Session guard: no restart while the code is fresh.
    await expect(as.action(api.whatsappConnect.start, {})).rejects.toThrow(/wait a minute/)
    expect(calls.filter((c) => c.url.includes('/instance/')).length).toBe(1)

    // Evolution sends a fresh code, then the phone scans it.
    const instance = body.instanceName
    await webhook(t, { event: 'qrcode.updated', instance, data: { qrcode: { base64: 'data:image/png;base64,QR3' } } })
    expect((await as.query(api.whatsappConnect.status, {})).qr).toBe('data:image/png;base64,QR3')
    await webhook(t, { event: 'connection.update', instance, data: { state: 'open', wuid: '233241234567@s.whatsapp.net' } })
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'open', qr: null, phone: '+233241234567' })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(true)
  })

  const created = (calls: { url: string; body: unknown }[]) =>
    calls.filter((c) => c.url.includes('/instance/create')).map((c) => c.body as { instanceName: string; number?: string })

  it('starts a fresh session for each new code, and removes the old one', async () => {
    const t = setup()
    const calls = linkFakes()
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await as.action(api.whatsappConnect.start, {})
    const first = created(calls)[0].instanceName

    vi.advanceTimersByTime(61 * 1000)
    await as.action(api.whatsappConnect.start, {})
    await settle(t)
    const second = created(calls)[1].instanceName
    expect(second).not.toBe(first)
    expect(calls.some((c) => c.url.includes(`/instance/delete/${first}`))).toBe(true)

    // Late news from the old session is ignored; the new one links.
    await webhook(t, { event: 'connection.update', instance: first, data: { state: 'open', wuid: '233241234567@s.whatsapp.net' } })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(false)
    await webhook(t, { event: 'connection.update', instance: second, data: { state: 'open', wuid: '233241234567@s.whatsapp.net' } })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(true)
  })

  it('relinks without a code when the old session is still linked on the server', async () => {
    const t = setup()
    const calls = linkFakes()
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await as.action(api.whatsappConnect.start, {})
    const first = created(calls)[0].instanceName
    vi.advanceTimersByTime(61 * 1000)
    mockFetch({
      [`${EVOLUTION}/instance/connectionState/`]: () => ({ instance: { state: 'open' } }),
      [`${EVOLUTION}/webhook/set/`]: () => ({}),
    })
    await as.action(api.whatsappConnect.start, {})
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'open' })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(true)
    expect(created(calls)).toHaveLength(1)
    expect(first).toMatch(/^stallo-/)
  })

  it('keeps linking by phone number off until it is switched on', async () => {
    const t = setup()
    const calls = linkFakes()
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    expect((await as.query(api.whatsappConnect.status, {})).pairingAvailable).toBe(false)
    await expect(as.action(api.whatsappConnect.start, { phone: '020 999 8888' })).rejects.toThrow(/isn’t available yet/)
    expect(created(calls)).toHaveLength(0)
  })

  it('says so when WhatsApp refuses a link', async () => {
    const t = setup()
    const calls = linkFakes()
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await as.action(api.whatsappConnect.start, {})
    const instance = created(calls)[0].instanceName
    await webhook(t, { event: 'connection.update', instance, data: { state: 'close', statusReason: 515 } })
    expect((await as.query(api.whatsappConnect.status, {})).error).toBeNull()
    await webhook(t, { event: 'connection.update', instance, data: { state: 'close', statusReason: 401 } })
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'close', error: expect.stringMatching(/didn’t accept/) })
  })

  it('links by phone number with a code to type instead of scanning', async () => {
    const t = setup()
    vi.stubEnv('WHATSAPP_PAIRING_CODE', 'true')
    const calls = fakes({
      [`${EVOLUTION}/instance/create`]: () => ({ qrcode: { base64: 'data:image/png;base64,QR1', pairingCode: 'ABCD1234' } }),
    })
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    await expect(as.action(api.whatsappConnect.start, { phone: '12345' })).rejects.toThrow(/WhatsApp number/)
    await as.action(api.whatsappConnect.start, { phone: '020 999 8888' })
    expect(created(calls)[0].number).toBe('233209998888')
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'connecting', pairingCode: 'ABCD1234', pairingPhone: '+233209998888' })

    // Each refresh brings a new code to type.
    const instance = created(calls)[0].instanceName
    await webhook(t, { event: 'qrcode.updated', instance, data: { qrcode: { base64: 'data:image/png;base64,QR2', pairingCode: 'wxyz5678' } } })
    expect((await as.query(api.whatsappConnect.status, {})).pairingCode).toBe('WXYZ5678')
    await webhook(t, { event: 'connection.update', instance, data: { state: 'open', wuid: '233209998888@s.whatsapp.net' } })
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'open', pairingCode: null, phone: '+233209998888' })
  })

  it('tells the seller when the phone logs out', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    linkFakes()
    const { as } = await linkedSeller(t)
    await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 401 } })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(false)
    await settle(t)
    const items = await t.run((ctx) => ctx.db.query('attentionItems').collect())
    expect(items.map((i) => i.type)).toContain('whatsapp_disconnected')
    const alerts = await t.run((ctx) => ctx.db.query('outboundMessages').collect())
    expect(alerts).toEqual([expect.objectContaining({ recipient: '+233241234567', via: 'sms', status: 'done' })])
  })

  it('stays quiet when a dropped link comes back by itself', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    fakes({ [`${EVOLUTION}/instance/connectionState/`]: () => ({ instance: { state: 'open' } }) })
    const { as } = await linkedSeller(t)
    await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 428 } })
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(true)
    await settle(t)
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(true)
    expect(await t.run((ctx) => ctx.db.query('attentionItems').collect())).toEqual([])
    expect(await t.run((ctx) => ctx.db.query('outboundMessages').collect())).toEqual([])
  })

  it('tells the seller if a dropped link hasn’t come back after a few minutes', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    fakes({ [`${EVOLUTION}/instance/connectionState/`]: () => ({ instance: { state: 'connecting' } }) })
    const { as } = await linkedSeller(t)
    await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 408 } })
    await settle(t)
    expect((await as.query(api.sellers.mine, {}))!.whatsappConnected).toBe(false)
    const items = await t.run((ctx) => ctx.db.query('attentionItems').collect())
    expect(items.map((i) => i.type)).toEqual(['whatsapp_disconnected'])
  })

  it('won’t link a number that another business already uses', async () => {
    const t = setup()
    const calls = linkFakes()
    const { sellerId: other } = await linkedSeller(t)
    await t.run((ctx) => ctx.db.patch(other, { whatsappDisplayPhone: '+233209998888' }))
    const as = await seller(t, '+233551234567', 'Kwame Shop')
    await as.action(api.whatsappConnect.start, {})
    const instance = (calls.find((c) => c.url.includes('/instance/create'))!.body as { instanceName: string }).instanceName
    await webhook(t, { event: 'connection.update', instance, data: { state: 'open', wuid: '233209998888@s.whatsapp.net' } })
    await settle(t)
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'close', error: expect.stringMatching(/another business/) })
    expect(calls.some((c) => c.url.includes(`/instance/logout/${instance}`))).toBe(true)
  })

  it('unlinks on request, without alerting the seller', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    const { as } = await linkedSeller(t)
    // Logging out makes Evolution report the session closed, as it would for a real drop.
    const calls = mockFetch({
      [`${EVOLUTION}/instance/logout/`]: async () => {
        await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 401 } })
        return { status: 'SUCCESS' }
      },
      [`${EVOLUTION}/instance/delete/`]: () => ({ status: 'SUCCESS' }),
    })
    await as.action(api.whatsappConnect.disconnect, {})
    await settle(t)
    expect(calls.some((c) => c.url.includes(`/instance/delete/${INSTANCE}`))).toBe(true)
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'none' })
    expect(await t.run((ctx) => ctx.db.query('attentionItems').collect())).toEqual([])
    expect(await t.run((ctx) => ctx.db.query('outboundMessages').collect())).toEqual([])
  })

  it('says linking isn’t available until Evolution is configured', async () => {
    const t = setup()
    vi.stubEnv('EVOLUTION_API_URL', '')
    const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
    expect((await as.query(api.whatsappConnect.status, {})).available).toBe(false)
    await expect(as.action(api.whatsappConnect.start, {})).rejects.toThrow(/isn’t set up/)
  })
})

describe('link resilience', () => {
  it('remembers that WhatsApp logged Stallo out and says why', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    fakes()
    const { as } = await linkedSeller(t)
    await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 401 } })
    await settle(t)
    const session = await t.run(async (ctx) => (await ctx.db.query('whatsappSessions').first())!)
    expect(session).toMatchObject({ state: 'close', closeReason: 401 })
    expect(session.closedAt).toBeTypeOf('number')
    expect(await as.query(api.whatsappConnect.status, {})).toMatchObject({ state: 'close', loggedOut: true })
    const [alert] = await t.run((ctx) => ctx.db.query('outboundMessages').collect())
    expect(alert.text).toMatch(/logged Stallo out.*Facebook.*Settings > WhatsApp/)
    const [item] = await t.run((ctx) => ctx.db.query('attentionItems').collect())
    expect(item.summary).toMatch(/Facebook/)
  })

  it('keeps the plain message when a dropped link doesn’t come back', async () => {
    const t = setup()
    vi.stubEnv('SMS_TEST_MODE', 'true')
    fakes({ [`${EVOLUTION}/instance/connectionState/`]: () => ({ instance: { state: 'close' } }) })
    const { as } = await linkedSeller(t)
    await webhook(t, { event: 'connection.update', instance: INSTANCE, data: { state: 'close', statusReason: 408 } })
    await settle(t)
    expect(await t.run(async (ctx) => (await ctx.db.query('whatsappSessions').first())!.closeReason)).toBe(408)
    expect((await as.query(api.whatsappConnect.status, {})).loggedOut).toBe(false)
    const [alert] = await t.run((ctx) => ctx.db.query('outboundMessages').collect())
    expect(alert.text).toMatch(/was unlinked/)
    expect(alert.text).not.toMatch(/Facebook/)
  })

  it('doesn’t answer template messages from Meta or other businesses', async () => {
    const t = setup()
    const calls = fakes()
    await linkedSeller(t)
    await webhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: {
        key: { remoteJid: '447974905090@s.whatsapp.net', fromMe: false, id: 'META1' },
        pushName: 'Meta',
        messageType: 'templateMessage',
        message: { templateMessage: { hydratedTemplate: { hydratedContentText: 'Your number was connected to a Page' } } },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    })
    await settle(t)
    expect(await t.run((ctx) => ctx.db.query('inboundMessages').collect())).toEqual([])
    expect(await t.run((ctx) => ctx.db.query('attentionItems').collect())).toEqual([])
    expect(calls.some((c) => c.url.includes('/message/sendText/'))).toBe(false)
  })

  it('answers a quick burst of messages with one reply', async () => {
    const t = setup()
    const calls = fakes()
    await linkedSeller(t)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Hello', 'B1'))
    await vi.advanceTimersByTimeAsync(1000)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Abeg', 'B2'))
    await vi.advanceTimersByTimeAsync(1000)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'I want 2 waakye', 'B3'))
    await settle(t)

    const ai = calls.filter((c) => c.url.includes('api.anthropic.com'))
    expect(ai).toHaveLength(1)
    const sent = ai[0].body as { messages: { content: string }[] }
    expect(sent.messages[0].content).toContain('Hello\nAbeg\nI want 2 waakye')
    const inbound = await t.run((ctx) => ctx.db.query('inboundMessages').collect())
    expect(inbound.map((m) => [m.whatsappMessageId, m.status, m.merged ?? false])).toEqual([
      ['B1', 'done', true],
      ['B2', 'done', true],
      ['B3', 'done', false],
    ])
    expect(calls.filter((c) => c.url.includes('/message/sendText/')).length).toBeLessThanOrEqual(1)
  })

  it('answers messages a while apart separately', async () => {
    const t = setup()
    const calls = fakes()
    await linkedSeller(t)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Hello', 'S1'))
    await settle(t)
    await webhook(t, textUpsert(INSTANCE, CUSTOMER_WA, 'Abeg', 'S2'))
    await settle(t)
    expect(calls.filter((c) => c.url.includes('api.anthropic.com'))).toHaveLength(2)
  })

  it('keeps a few seconds between messages on a newly linked number', async () => {
    const t = setup()
    fakes()
    const { sellerId } = await linkedSeller(t, 2 * 24 * HOUR)
    await customerWrote(t, sellerId)
    await t.run((ctx) =>
      ctx.db.insert('outboundMessages', { sellerId, channel: 'seller', recipient: '+233200000001', text: 'x', status: 'done', sentAt: Date.now() - 1000, createdAt: Date.now() }),
    )
    const id = await queue(t, sellerId, 'Next one')
    await t.action(internal.outbound.send, { id })
    expect((await message(t, id)).status).toBe('pending')
    await settle(t)
    expect((await message(t, id)).status).toBe('done')
  })

  it('doesn’t hold messages on an older link', async () => {
    const t = setup()
    const calls = fakes()
    const { sellerId } = await linkedSeller(t)
    await customerWrote(t, sellerId)
    await t.run((ctx) =>
      ctx.db.insert('outboundMessages', { sellerId, channel: 'seller', recipient: '+233200000001', text: 'x', status: 'done', sentAt: Date.now() - 1000, createdAt: Date.now() }),
    )
    const id = await queue(t, sellerId, 'Right away')
    await t.action(internal.outbound.send, { id })
    expect((await message(t, id)).sendingAt).toBeTypeOf('number')
    await settle(t)
    expect(calls.some((c) => c.url.includes('/message/sendText/'))).toBe(true)
  })
})

describe('hidden @lid chats', () => {
  it('replies in the chat the customer wrote from, not to the plain number', async () => {
    const t = setup()
    const calls = fakes()
    await linkedSeller(t)
    await webhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: {
        key: { remoteJid: '211922393763956@lid', remoteJidAlt: `${CUSTOMER_WA}@s.whatsapp.net`, addressingMode: 'lid', fromMe: false, id: 'LID1' },
        pushName: 'Kwesi',
        messageType: 'conversation',
        message: { conversation: 'Hello' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    })
    await settle(t)
    const inbound = await t.run(async (ctx) => (await ctx.db.query('inboundMessages').first())!)
    expect(inbound.from).toBe(CUSTOMER)
    const sends = calls.filter((c) => c.url.includes('/message/sendText/'))
    expect(sends).toHaveLength(1)
    expect((sends[0].body as { number: string }).number).toBe('211922393763956@lid')
    const read = calls.find((c) => c.url.includes('/chat/markMessageAsRead/'))
    expect(JSON.stringify(read?.body)).toContain('211922393763956@lid')
  })

  it('still sends to the number when there is no chat id', async () => {
    const t = setup()
    const calls = fakes()
    const { sellerId } = await linkedSeller(t)
    await t.run((ctx) =>
      ctx.db.insert('inboundMessages', {
        whatsappMessageId: 'OLD1',
        sellerId,
        instance: INSTANCE,
        from: CUSTOMER,
        raw: { id: 'OLD1', from: CUSTOMER_WA, type: 'text', text: { body: 'Hi' } },
        status: 'done',
        attempts: 1,
        receivedAt: Date.now(),
      }),
    )
    const id = await queue(t, sellerId, 'Hello')
    await t.action(internal.outbound.send, { id })
    await settle(t)
    const send = calls.find((c) => c.url.includes('/message/sendText/'))
    expect((send!.body as { number: string }).number).toBe(CUSTOMER_WA)
  })
})

describe('hidden @lid chats, as Evolution 2.3 sends them', () => {
  it('looks up the hidden chat id the webhook left out and replies there', async () => {
    const t = setup()
    const calls = fakes({
      [`${EVOLUTION}/chat/findMessages/`]: () => ({ messages: { records: [{ key: { id: 'LID2', remoteJid: '211922393763956@lid' } }] } }),
    })
    await linkedSeller(t)
    await webhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: {
        // Evolution replaced the @lid id with the phone number; only addressingMode is left.
        key: { remoteJid: `${CUSTOMER_WA}@s.whatsapp.net`, remoteJidAlt: `${CUSTOMER_WA}@s.whatsapp.net`, addressingMode: 'lid', fromMe: false, id: 'LID2' },
        pushName: 'Kwesi',
        messageType: 'conversation',
        message: { conversation: 'Hello' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    })
    await settle(t)
    const sends = calls.filter((c) => c.url.includes('/message/sendText/'))
    expect(sends).toHaveLength(1)
    expect((sends[0].body as { number: string }).number).toBe('211922393763956@lid')
  })

  it('still replies to the number if the lookup fails', async () => {
    const t = setup()
    const calls = fakes({ [`${EVOLUTION}/chat/findMessages/`]: () => new Response('down', { status: 500 }) })
    await linkedSeller(t)
    await webhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: {
        key: { remoteJid: `${CUSTOMER_WA}@s.whatsapp.net`, remoteJidAlt: `${CUSTOMER_WA}@s.whatsapp.net`, addressingMode: 'lid', fromMe: false, id: 'LID3' },
        pushName: 'Kwesi',
        messageType: 'conversation',
        message: { conversation: 'Hello' },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    })
    await settle(t)
    const sends = calls.filter((c) => c.url.includes('/message/sendText/'))
    expect(sends).toHaveLength(1)
    expect((sends[0].body as { number: string }).number).toBe(CUSTOMER_WA)
  })
})
