import { describe, expect, it } from 'vitest'
import { seller, setup, type T } from '../test/convexTest'
import { api, internal } from './_generated/api'

/** The evening SMS summary: sent when there is something to report, skipped on an empty day. */

async function linkedSeller(t: T) {
  const as = await seller(t, '+233241234567', 'Ama’s Kitchen')
  const sellerId = (await as.query(api.sellers.mine, {}))!._id
  await t.run((ctx) => ctx.db.patch(sellerId, { whatsappInstance: 'stallo-sum01', whatsappConnectedAt: Date.now() }))
  return sellerId
}

const sms = (t: T) => t.run((ctx) => ctx.db.query('outboundMessages').collect())

describe('daily summary', () => {
  it('sends nothing on a day with no orders and nothing waiting', async () => {
    const t = setup()
    await linkedSeller(t)
    await t.mutation(internal.summary.sendDaily, {})
    expect(await sms(t)).toHaveLength(0)
  })

  it('texts the seller when something needs attention', async () => {
    const t = setup()
    const sellerId = await linkedSeller(t)
    await t.run((ctx) =>
      ctx.db.insert('attentionItems', { sellerId, type: 'low_confidence', summary: 'Check this order', resolved: false, createdAt: Date.now() }),
    )
    await t.mutation(internal.summary.sendDaily, {})
    const sent = await sms(t)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ recipient: '+233241234567', via: 'sms' })
    expect(sent[0].text).toContain('1 need attention')
  })
})
