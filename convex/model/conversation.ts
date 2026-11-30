import type { Doc, Id } from '../_generated/dataModel'
import { internal } from '../_generated/api'
import type { MutationCtx, QueryCtx } from '../_generated/server'
import type { Extraction } from '../integrations/assistant'
import { decide, type PictureMatch } from '../integrations/vision'
import { findDigitalAddress } from '../lib/address'
import { toE164Ghana } from '../lib/phone'
import { raiseAttention } from './attention'
import { copy, receiverLabel } from './copy'
import { calculateFee, cashAllowed, sellerFeeConfig } from './fees'
import { onlineAmount, startFulfilment } from './fulfilment'
import { deliveredAt, inProgressOrder, latestPaidOrder, nextOrderNumber, orderLabel, subtotalOf, transition } from './orders'
import { queueInOrder, queueMessage } from './outbound'
import { buyerName, otherReceiver, textReceiver } from './receiver'

/**
 * What happens when a customer writes to a seller. The assistant only says what
 * the message means; every order change, price and reply is decided here.
 */

const HISTORY_LIMIT = 12
const OPEN_STATUSES = new Set<Doc<'orders'>['status']>(['draft', 'awaiting_confirmation', 'awaiting_payment'])

export type CustomerInput =
  | { kind: 'text'; text: string; extraction: Extraction; threshold: number }
  | { kind: 'location'; text: string; address: string; location: { lat: number; lng: number } }
  | { kind: 'media'; text: string; mediaType: string }
  | { kind: 'image'; text: string; match: PictureMatch | null }

type State = {
  seller: Doc<'sellers'>
  customer: Doc<'customers'>
  conversation: Doc<'conversations'>
  order: Doc<'orders'> | null
  products: Doc<'products'>[]
  replies: string[]
}

export async function findOrCreateCustomer(
  ctx: MutationCtx,
  sellerId: Id<'sellers'>,
  phone: string,
  profileName?: string,
): Promise<Doc<'customers'>> {
  const existing = await ctx.db
    .query('customers')
    .withIndex('by_seller_and_phone', (q) => q.eq('sellerId', sellerId).eq('phone', phone))
    .unique()
  if (existing) {
    if (!existing.name && profileName) await ctx.db.patch(existing._id, { name: profileName })
    return existing.name || !profileName ? existing : { ...existing, name: profileName }
  }
  const id = await ctx.db.insert('customers', { sellerId, phone, ...(profileName ? { name: profileName } : {}) })
  return (await ctx.db.get(id))!
}

export async function findOrCreateConversation(
  ctx: MutationCtx,
  sellerId: Id<'sellers'>,
  customerId: Id<'customers'>,
  // A chat the seller starts from their phone doesn't open the 24-hour reply window (ADR 0002: inbound only).
  lastInboundAt = Date.now(),
): Promise<Doc<'conversations'>> {
  const existing = await ctx.db
    .query('conversations')
    .withIndex('by_seller_and_customer', (q) => q.eq('sellerId', sellerId).eq('customerId', customerId))
    .unique()
  if (existing) return existing
  const id = await ctx.db.insert('conversations', { sellerId, customerId, state: 'idle', lastInboundAt, history: [] })
  return (await ctx.db.get(id))!
}

/**
 * Human takeover. When the seller types to a customer on their own phone,
 * Stallo stops answering that customer so they never get two different replies.
 * Each reply from the seller restarts the quiet period. The seller can hand the
 * chat back sooner from the dashboard.
 */
export const SELLER_QUIET_MS = 3 * 60 * 60 * 1000

/** Thanks in English, Twi and Pidgin ("medaase", "tanks"). */
const THANKS = /\b(thank|thanks|thx|tnx|tanks|tank you|medaase|medase|appreciate)/i

/** How long a read-back receiver number waits for the buyer's yes. */
const PENDING_CHANGE_MS = 30 * 60 * 1000

export function sellerIsHandling(conversation: Pick<Doc<'conversations'>, 'sellerActiveUntil'> | null, now = Date.now()) {
  return conversation?.sellerActiveUntil !== undefined && conversation.sellerActiveUntil > now
}

/** Records a reply the seller typed on their phone and pauses Stallo in that chat. */
export async function recordSellerReply(
  ctx: MutationCtx,
  sellerId: Id<'sellers'>,
  customerPhone: string,
  reply: { id: string; text: string },
): Promise<void> {
  const customer = await findOrCreateCustomer(ctx, sellerId, customerPhone)
  const conversation = await findOrCreateConversation(ctx, sellerId, customer._id, 0)
  const history = conversation.history ?? []
  if (history.some((h) => h.id === reply.id)) return // A webhook retry of the same message.
  const now = Date.now()
  await ctx.db.patch(conversation._id, {
    history: [...history, { from: 'seller' as const, text: reply.text.slice(0, 500), at: now, id: reply.id }].slice(-HISTORY_LIMIT),
    sellerActiveUntil: now + SELLER_QUIET_MS,
  })
}

/**
 * Two bots answering each other. Some sellers already run an auto-reply bot on
 * their WhatsApp; it answers Stallo, Stallo answers it, and so on, burning the
 * hourly limit and risking the number. When Stallo has already replied this many
 * times in a short window and the other side keeps firing back, Stallo goes quiet
 * in that chat (the same pause as a human takeover, so the seller can hand it back
 * from the dashboard) and tells the seller once.
 */
export const BOT_WINDOW_MS = 2 * 60 * 1000
export const BOT_REPLIES = 5
export const BOT_INBOUND = 6
export const BOT_PAUSE_MS = 60 * 60 * 1000

export async function looksLikeBotLoop(ctx: QueryCtx, sellerId: Id<'sellers'>, phone: string, now = Date.now()): Promise<boolean> {
  const since = now - BOT_WINDOW_MS
  const inbound = await ctx.db
    .query('inboundMessages')
    .withIndex('by_seller_from_received', (q) => q.eq('sellerId', sellerId).eq('from', phone).gt('receivedAt', since))
    .take(BOT_INBOUND)
  if (inbound.length < BOT_INBOUND) return false
  let replies = 0
  for (const status of ['done', 'pending'] as const) {
    const recent = await ctx.db
      .query('outboundMessages')
      .withIndex('by_seller_recipient_status', (q) => q.eq('sellerId', sellerId).eq('recipient', phone).eq('status', status))
      .order('desc')
      .take(BOT_REPLIES * 2)
    replies += recent.filter((m) => m._creationTime > since).length
  }
  return replies >= BOT_REPLIES
}

/** Stop replying in a chat that looks like another bot, and tell the seller. */
export async function pauseForBotLoop(ctx: MutationCtx, inbound: Doc<'inboundMessages'>, seller: Doc<'sellers'>, text: string) {
  const customer = await findOrCreateCustomer(ctx, seller._id, inbound.from!, inbound.profileName)
  const conversation = await findOrCreateConversation(ctx, seller._id, customer._id)
  const now = Date.now()
  await ctx.db.patch(conversation._id, {
    history: [...(conversation.history ?? []), { from: 'customer' as const, text: text.slice(0, 500), at: now }].slice(-HISTORY_LIMIT),
    lastInboundAt: now,
    sellerActiveUntil: now + BOT_PAUSE_MS,
  })
  await raiseAttention(ctx, {
    sellerId: seller._id,
    type: 'auto_reply_loop',
    inboundMessageId: inbound._id,
    summary: `${customer.name ?? customer.phone} is answering every message instantly, like an automatic reply bot, so Stallo stopped replying in that chat for an hour. If it's a real customer, reply to them yourself or let Stallo reply again.`,
  })
}

/** A customer wrote while the seller is replying by hand: keep it for context, but don't answer. */
export async function recordWhileSellerHandling(ctx: MutationCtx, inbound: Doc<'inboundMessages'>, seller: Doc<'sellers'>, text: string) {
  const customer = await findOrCreateCustomer(ctx, seller._id, inbound.from!, inbound.profileName)
  const conversation = await findOrCreateConversation(ctx, seller._id, customer._id)
  const now = Date.now()
  await ctx.db.patch(conversation._id, {
    history: [...(conversation.history ?? []), { from: 'customer' as const, text: text.slice(0, 500), at: now }].slice(-HISTORY_LIMIT),
    lastInboundAt: now,
  })
}

export async function activeProducts(ctx: MutationCtx, sellerId: Id<'sellers'>) {
  const all = await ctx.db
    .query('products')
    .withIndex('by_seller', (q) => q.eq('sellerId', sellerId))
    .take(500)
  return all.sort((a, b) => a.name.localeCompare(b.name))
}

/** The order this conversation is working on, if it's still open. */
export async function openOrder(ctx: MutationCtx, conversation: Doc<'conversations'>) {
  if (!conversation.draftOrderId) return null
  const order = await ctx.db.get(conversation.draftOrderId)
  return order && OPEN_STATUSES.has(order.status) ? order : null
}

export async function handleCustomerMessage(
  ctx: MutationCtx,
  inbound: Doc<'inboundMessages'>,
  seller: Doc<'sellers'>,
  input: CustomerInput,
): Promise<void> {
  const customer = await findOrCreateCustomer(ctx, seller._id, inbound.from!, inbound.profileName)
  const conversation = await findOrCreateConversation(ctx, seller._id, customer._id)
  const products = await activeProducts(ctx, seller._id)
  const state: State = { seller, customer, conversation, order: await openOrder(ctx, conversation), products, replies: [] }

  if (input.kind === 'media') {
    state.replies.push(copy.unsupportedMedia(seller.businessName))
    await raiseAttention(ctx, {
      sellerId: seller._id,
      type: 'low_confidence',
      inboundMessageId: inbound._id,
      summary: `${customer.name ?? customer.phone} sent a ${input.mediaType} message. Reply to them on WhatsApp.`,
      notify: true,
    })
  } else if (input.kind === 'image') {
    await handlePicture(ctx, state, inbound, input)
  } else if (input.kind === 'location') {
    await ctx.db.patch(customer._id, { lastAddress: input.address })
    const latest = state.order ? null : await latestPaidOrder(ctx, seller._id, customer._id)
    const paid = latest?.open ?? null
    if (state.order && state.order.status !== 'awaiting_payment') {
      await updateBasket(ctx, state, { items: null, address: input.address, location: input.location, unmatched: [] })
    } else if (latest?.justDelivered) {
      state.replies.push(copy.alreadyDelivered(latest.justDelivered, deliveredAt(latest.justDelivered) ?? Date.now(), paid))
    } else if (paid) {
      // A map pin after paying is where the order should go.
      await changePaidOrder(ctx, state, inbound, paid, input.text, { address: input.address, location: input.location })
    } else {
      state.replies.push(`Thanks, I've saved your location. ${copy.askWhatToOrder(products.filter((p) => p.active))}`)
    }
  } else {
    await handleText(ctx, state, inbound, input)
  }

  await finish(ctx, state, input.text)
}

/**
 * A picture (often a TikTok or status screenshot). A clear match goes into the
 * basket; close calls are offered as choices; anything else goes to the seller
 * with the picture attached.
 */
async function handlePicture(
  ctx: MutationCtx,
  state: State,
  inbound: Doc<'inboundMessages'>,
  input: Extract<CustomerInput, { kind: 'image' }>,
) {
  const { seller, customer } = state
  const available = state.products.filter((p) => p.active && p.stock > 0)
  const byId = new Map(state.products.map((p) => [p._id as string, p]))
  const decision = input.match ? decide(input.match) : null

  if (decision?.kind === 'match') {
    const product = byId.get(decision.productId)!
    if (!product.active || product.stock <= 0) {
      state.replies.push(`${copy.pictureSoldOut(product)} ${copy.askWhatToOrder(available)}`)
      return
    }
    const current = state.order && state.order.status !== 'awaiting_payment' ? state.order.items : []
    const items = current.map((i) => ({ product_id: i.productId as string, quantity: i.qty }))
    const line = items.find((i) => i.product_id === product._id)
    if (line) line.quantity += 1
    else items.push({ product_id: product._id, quantity: 1 })
    state.replies.push(copy.pictureMatched(product))
    await updateBasket(ctx, state, { items, address: null, unmatched: [] })
    return
  }

  if (decision?.kind === 'choose') {
    const options = decision.productIds.map((id) => byId.get(id)!).filter((p) => p.active && p.stock > 0)
    if (options.length > 0) {
      state.replies.push(copy.pictureChoose(options))
      return
    }
  }

  const who = customer.name ?? customer.phone
  const seen = input.match?.description ? ` It looks like: ${input.match.description}` : ''
  state.replies.push(input.match ? copy.pictureNoMatch(seller.businessName, available) : copy.pictureReceived(seller.businessName))
  await raiseAttention(ctx, {
    sellerId: seller._id,
    type: 'low_confidence',
    orderId: state.order?._id,
    inboundMessageId: inbound._id,
    summary: `${who} sent a picture Stallo couldn't match to a product.${seen} See it here and reply on WhatsApp.`.slice(0, 400),
    notify: true,
  })
}

async function handleText(
  ctx: MutationCtx,
  state: State,
  inbound: Doc<'inboundMessages'>,
  input: Extract<CustomerInput, { kind: 'text' }>,
) {
  const { extraction } = input
  const { seller, customer } = state
  const available = state.products.filter((p) => p.active && p.stock > 0)

  if (extraction.customer_name && !customer.name) {
    await ctx.db.patch(customer._id, { name: extraction.customer_name })
    state.customer = { ...customer, name: extraction.customer_name }
  }

  // "What's the code?" while an order is with a rider: send a fresh delivery code.
  if (/\b(code|pin)\b/i.test(input.text)) {
    const outForDelivery = await ctx.db
      .query('orders')
      .withIndex('by_seller_and_status', (q) => q.eq('sellerId', seller._id).eq('status', 'dispatched'))
      .order('desc')
      .take(50)
    const mine = outForDelivery.find((o) => o.customerId === customer._id)
    if (mine?.deliveryId) {
      await ctx.scheduler.runAfter(0, internal.deliveries.resendPin, { deliveryId: mine.deliveryId })
      return
    }
  }

  // Yes or no to a new receiver number we read back.
  const saysYes = extraction.intent === 'confirm' || /^\W*(yes|yeah|yep|ok|okay|correct|confirm|aane|yoo)\W*$/i.test(input.text)
  const saysNo = extraction.intent === 'cancel' || /^\W*(no|nope|daabi|wrong)\W*$/i.test(input.text)
  if (state.order === null && (saysYes || saysNo)) {
    const paid = await inProgressOrder(ctx, seller._id, customer._id)
    const pending = paid?.pendingChange
    if (paid && pending && Date.now() - pending.at < PENDING_CHANGE_MS) {
      if (saysNo) {
        await ctx.db.patch(paid._id, { pendingChange: undefined })
        state.replies.push(copy.pendingChangeDropped(paid))
        return
      }
      await changePaidOrder(
        ctx,
        state,
        inbound,
        paid,
        input.text,
        {
          address: pending.address ?? null,
          location: pending.location,
          recipient: { name: pending.recipientName ?? null, phone: pending.recipientPhone },
          outsideArea: pending.outsideArea ?? null,
        },
        true,
      )
      return
    }
  }

  // About an order that's already paid. Stallo answers "where is it" and makes safe
  // delivery changes itself; money and complaints go to the seller. Never a new order.
  const wantsNoNewItems = extraction.items === null || extraction.items.length === 0
  const request = extraction.paid_order_request ?? (extraction.intent === 'cancel' ? 'cancel' : null)
  if (state.order === null && wantsNoNewItems && request) {
    const { open: paid, justDelivered } = await latestPaidOrder(ctx, seller._id, customer._id)
    // The latest order was delivered already: say so, rather than quietly acting on an older one
    // (unless the customer names the older one, as the reply tells them to).
    const namesOpen = paid?.number !== undefined && new RegExp(`(^|[^0-9])${paid.number}([^0-9]|$)`).test(input.text)
    if (justDelivered && !namesOpen) {
      if (request === 'where' || request === 'change_delivery') {
        state.replies.push(copy.alreadyDelivered(justDelivered, deliveredAt(justDelivered) ?? Date.now(), paid))
      } else {
        await passToSeller(ctx, state, inbound, justDelivered, input.text)
      }
      return
    }
    if (paid) {
      if (request === 'where') {
        const delivery = paid.deliveryId ? await ctx.db.get(paid.deliveryId) : null
        state.replies.push(copy.orderStatus(seller.businessName, paid, delivery?.riderName ?? null))
      } else if (request === 'change_delivery') {
        await changePaidOrder(ctx, state, inbound, paid, input.text, {
          ...deliveryDetails(extraction),
          address: extraction.address,
        })
      } else {
        await passToSeller(ctx, state, inbound, paid, input.text)
      }
      return
    }
  }

  // "Cash" in reply to the order summary.
  if (state.order?.status === 'awaiting_confirmation' && /^\W*(cash|pay (on|at) delivery|cash on delivery)\W*$/i.test(input.text)) {
    await confirmOrder(ctx, state, 'cash')
    return
  }

  // We just asked where to deliver: a reply that doesn't change the basket is the address,
  // however unsure the model is about it ("Knust", "Madina zongo junction").
  const order = state.order
  const waitingForAddress = order !== null && order.status === 'draft' && order.items.length > 0 && !order.address
  if (waitingForAddress && extraction.items === null && extraction.intent !== 'cancel' && extraction.intent !== 'greeting') {
    await updateBasket(ctx, state, {
      ...deliveryDetails(extraction),
      items: null,
      address: extraction.address ?? input.text.trim().slice(0, 300),
      unmatched: [],
    })
    return
  }
  // An address or receiver given alongside a question or remark still belongs on the open order.
  if (
    order !== null &&
    order.status !== 'awaiting_payment' &&
    (extraction.address || extraction.recipient_name || extraction.recipient_phone) &&
    (extraction.intent === 'question' || extraction.intent === 'other') &&
    extraction.confidence >= input.threshold
  ) {
    await updateBasket(ctx, state, { ...deliveryDetails(extraction), items: extraction.items, unmatched: extraction.unmatched })
    return
  }

  if (extraction.confidence < input.threshold && extraction.intent !== 'greeting') {
    state.replies.push(copy.holding(seller.businessName))
    await raiseAttention(ctx, {
      sellerId: seller._id,
      type: 'low_confidence',
      orderId: state.order?._id,
      inboundMessageId: inbound._id,
      summary: `Not sure what ${customer.name ?? customer.phone} meant: “${input.text.slice(0, 200)}”. Reply to them on WhatsApp.`,
      notify: true,
    })
    return
  }

  switch (extraction.intent) {
    case 'greeting': {
      if (state.order) {
        state.replies.push(extraction.reply ?? copy.askWhatToOrder(available))
        return
      }
      // "Thank you" after paying is not the start of a new order; "Hello" still gets the menu.
      const paid = THANKS.test(input.text) ? await inProgressOrder(ctx, seller._id, customer._id) : null
      state.replies.push(paid ? copy.paidOrderThanks(paid) : copy.welcome(seller.businessName, available))
      return
    }
    case 'question':
    case 'other': {
      if (extraction.needs_business) {
        // Only the seller knows (location, hours, fees...): never let the model guess.
        state.replies.push(copy.holding(seller.businessName))
        await raiseAttention(ctx, {
          sellerId: seller._id,
          type: 'low_confidence',
          orderId: state.order?._id,
          inboundMessageId: inbound._id,
          summary: `${customer.name ?? customer.phone} asked something only you can answer: “${input.text.slice(0, 200)}”. Reply to them on WhatsApp.`,
        })
        return
      }
      state.replies.push(extraction.reply ?? copy.holding(seller.businessName))
      return
    }
    case 'cancel': {
      if (state.order) {
        await transition(ctx, state.order, 'cancelled', {
          note: 'Cancelled by the customer on WhatsApp',
          ...(state.order.paymentStatus === 'pending' ? { paymentStatus: 'none' as const } : {}),
        })
        await ctx.db.patch(state.conversation._id, { state: 'idle', draftOrderId: undefined })
        state.order = null
        state.replies.push(copy.cancelledByCustomer())
      } else {
        state.replies.push(copy.nothingToCancel())
      }
      return
    }
    case 'confirm': {
      await confirmOrder(ctx, state, extraction.pay_with === 'cash' ? 'cash' : 'online')
      return
    }
    case 'order': {
      if (state.products.length === 0) {
        state.replies.push(copy.holding(seller.businessName))
        await raiseAttention(ctx, {
          sellerId: seller._id,
          type: 'stock_problem',
          summary: `${customer.name ?? customer.phone} wants to order, but you have no products in Stallo yet. Add them, then reply to the customer.`,
          notify: true,
        })
        return
      }
      await updateBasket(ctx, state, { ...deliveryDetails(extraction), items: extraction.items, unmatched: extraction.unmatched })
      return
    }
  }
}

/**
 * Paid orders. The customer can change where one goes without the seller: freely
 * before it leaves, and once while it's with the rider (the rider gets an SMS and
 * a new receiver gets a new delivery code). Anything about money, complaints, a
 * second change on the road, or an address outside the delivery areas goes to
 * the seller.
 */
export const CHANGES_WHILE_OUT = 1

async function passToSeller(
  ctx: MutationCtx,
  state: State,
  inbound: Doc<'inboundMessages'>,
  order: Doc<'orders'>,
  text: string,
  options: { reply?: string; summary?: string } = {},
) {
  const { seller, customer } = state
  const who = customer.name ?? customer.phone
  state.replies.push(options.reply ?? copy.aboutPaidOrder(order, seller.businessName))
  await raiseAttention(ctx, {
    sellerId: seller._id,
    type: 'low_confidence',
    orderId: order._id,
    inboundMessageId: inbound._id,
    summary: options.summary ?? `${who} wrote about paid order ${orderLabel(order)}: “${text.slice(0, 200)}”. Reply to them on WhatsApp.`,
    notify: true,
    addToOpen: true,
  })
}

async function changePaidOrder(
  ctx: MutationCtx,
  state: State,
  inbound: Doc<'inboundMessages'>,
  order: Doc<'orders'>,
  text: string,
  change: {
    address: string | null
    location?: { lat: number; lng: number }
    recipient?: { name: string | null; phone: string | null }
    outsideArea?: boolean | null
  },
  confirmed = false,
) {
  const { seller, customer } = state
  const who = customer.name ?? customer.phone
  const recipient = change.recipient
  if (!change.address && !change.location && !recipient?.name && !recipient?.phone) {
    state.replies.push(copy.askChangeDetails(order))
    return
  }

  const out = order.status === 'dispatched'
  if (out && (order.changesWhileOut ?? 0) >= CHANGES_WHILE_OUT) {
    await passToSeller(ctx, state, inbound, order, text, {
      reply: copy.changeNeedsSeller(order, seller.businessName),
      summary: `${who} wants to change order ${orderLabel(order)} again while it's with the rider: “${text.slice(0, 200)}”. Tell the rider or reply to them on WhatsApp.`,
    })
    return
  }

  const addressChanged = Boolean(change.address) && change.address !== order.address
  const address = addressChanged ? change.address : (order.address ?? null)
  const { fields, notes } = deliveryFields(state, order, change, address, addressChanged)
  if (fields.outsideDeliveryArea) {
    await passToSeller(ctx, state, inbound, order, text, {
      reply: `${copy.outsideDeliveryArea(seller.businessName, seller.deliveryAreas ?? '')} I haven’t changed order ${orderLabel(order)} yet.`,
      summary: `${who} wants paid order ${orderLabel(order)} delivered to “${change.address}”, which may be outside your delivery areas. Reply to them on WhatsApp.`,
    })
    return
  }

  // A new receiver named without a number: the old receiver's number no longer applies.
  const newName = fields.recipientName !== undefined && fields.recipientName !== order.recipientName
  if (newName && fields.recipientPhone === undefined) fields.recipientPhone = undefined
  const newPhone = 'recipientPhone' in fields && fields.recipientPhone !== order.recipientPhone
  if (!addressChanged && !change.location && !newName && !newPhone) {
    state.replies.push(...(notes.length > 0 ? notes : [copy.askChangeDetails(order)]))
    return
  }

  // A number we can't read: change nothing and ask for it again.
  if (change.recipient?.phone && toE164Ghana(change.recipient.phone) === null) {
    state.replies.push(...notes)
    return
  }

  // A new receiver number is read back first: a typo would send the code to a stranger.
  if (!confirmed && fields.recipientPhone !== undefined && fields.recipientPhone !== order.recipientPhone) {
    await ctx.db.patch(order._id, {
      pendingChange: {
        address: change.address ?? undefined,
        location: change.location,
        recipientName: change.recipient?.name ?? undefined,
        recipientPhone: fields.recipientPhone,
        outsideArea: change.outsideArea ?? undefined,
        at: Date.now(),
      },
    })
    state.replies.push(copy.confirmNewReceiver(order, fields.recipientName ?? order.recipientName ?? null, fields.recipientPhone, address))
    return
  }

  const now = Date.now()
  const preview = { ...order, ...fields, address: address ?? undefined }
  const what = [receiverLabel(preview) ? `to ${receiverLabel(preview)}` : null, preview.address ? `at ${preview.address}` : null].filter(Boolean).join(' ')
  await ctx.db.patch(order._id, {
    ...fields,
    ...(addressChanged ? { address: change.address! } : {}),
    ...(out ? { changesWhileOut: (order.changesWhileOut ?? 0) + 1 } : {}),
    pendingChange: undefined,
    timeline: [...order.timeline, { status: order.status, at: now, note: `Customer changed the delivery: now ${what}`.slice(0, 300) }],
  })
  const updated = (await ctx.db.get(order._id))!
  const delivery = out && updated.deliveryId ? await ctx.db.get(updated.deliveryId) : null
  const withRider = delivery !== null && delivery.status === 'dispatched'
  // A different receiver while it's with the rider: always a new code, so the old one stops working.
  // It goes to the new receiver by SMS when they have their own number, and to the buyer either way.
  const receiverChanged = withRider && (newName || newPhone)
  const newCode = !receiverChanged ? null : otherReceiver(updated, customer) ? 'receiver' : 'buyer'

  state.replies.push(...notes, copy.orderChanged(updated, { rider: withRider, newCode }))
  // The old receiver was told it was coming; the new one is told now (or gets the code below).
  if (newPhone) {
    const before = otherReceiver(order, customer)
    const after = otherReceiver(updated, customer)
    if (before && before !== after) await textReceiver(ctx, order, before, copy.receiverNoLonger(seller.businessName, order, buyerName(customer)))
    if (after && !withRider) await textReceiver(ctx, updated, after, copy.receiverExpecting(seller.businessName, updated, buyerName(customer)))
  }
  if (withRider) {
    await queueMessage(ctx, { sellerId: seller._id, orderId: order._id, to: delivery.riderPhone, text: copy.riderOrderChanged(seller.businessName, updated), via: 'sms' })
    // The new receiver needs the code; the old one stops working.
    if (newCode) await ctx.scheduler.runAfter(0, internal.deliveries.resendPin, { deliveryId: delivery._id })
  }
}

/** The delivery details the assistant read from a message. */
function deliveryDetails(extraction: Extraction) {
  return {
    address: extraction.address,
    recipient: { name: extraction.recipient_name, phone: extraction.recipient_phone },
    outsideArea: extraction.outside_delivery_area,
  }
}

/**
 * Applies basket and address changes, then asks for whatever is missing or for
 * confirmation. Prices and availability always come from the product list.
 */
async function updateBasket(
  ctx: MutationCtx,
  state: State,
  change: {
    items: { product_id: string; quantity: number }[] | null
    address: string | null
    location?: { lat: number; lng: number }
    recipient?: { name: string | null; phone: string | null }
    outsideArea?: boolean | null
    unmatched: string[]
  },
) {
  const { seller, customer } = state
  let order = state.order

  // An unpaid order that already has a payment link is replaced by a new one.
  if (order?.status === 'awaiting_payment') {
    await transition(ctx, order, 'cancelled', { note: 'Customer changed the order before paying', paymentStatus: 'none' })
    order = null
  }
  const base = order?.items ?? state.order?.items ?? []
  const byId = new Map(state.products.map((p) => [p._id as string, p]))

  const unavailable = [...change.unmatched]
  const notes: string[] = []
  const wanted = change.items ?? base.map((i) => ({ product_id: i.productId as string, quantity: i.qty }))
  const items: Doc<'orders'>['items'] = []
  for (const want of wanted) {
    const product = byId.get(want.product_id)
    if (!product) continue
    if (!product.active || product.stock <= 0) {
      unavailable.push(product.name)
      continue
    }
    const qty = Math.min(want.quantity, product.stock)
    if (qty < want.quantity) notes.push(copy.limitedStock(product.name, product.stock))
    items.push({ productId: product._id, name: product.name, unitPricePesewas: product.pricePesewas, qty })
  }

  let usingSavedAddress = false
  let address = change.address ?? order?.address ?? state.order?.address
  if (!address && customer.lastAddress) {
    address = customer.lastAddress
    usingSavedAddress = true
  }
  if (change.address) await ctx.db.patch(customer._id, { lastAddress: change.address })

  const previous = order ?? state.order
  const addressChanged = Boolean(change.address) && change.address !== previous?.address
  const delivery = deliveryFields(state, previous, change, address, addressChanged)

  const subtotal = subtotalOf(items)
  const deliveryFee = items.length > 0 ? (seller.deliveryFeePesewas ?? 0) : 0
  const fields = {
    items,
    subtotalPesewas: subtotal,
    feePesewas: 0,
    deliveryFeePesewas: deliveryFee,
    totalPesewas: subtotal + deliveryFee,
    address,
    ...delivery.fields,
  }

  if (order === null) {
    const id = await ctx.db.insert('orders', {
      sellerId: seller._id,
      customerId: customer._id,
      number: await nextOrderNumber(ctx, seller._id),
      ...fields,
      status: 'draft',
      paymentStatus: 'none',
      timeline: [{ status: 'draft', at: Date.now() }],
      createdAt: Date.now(),
    })
    order = (await ctx.db.get(id))!
  } else {
    await ctx.db.patch(order._id, fields)
    order = { ...order, ...fields }
  }

  if (unavailable.length > 0) state.replies.push(copy.unavailable(unavailable))
  state.replies.push(...notes, ...delivery.notes)
  if (delivery.newlyOutside) {
    await raiseAttention(ctx, {
      sellerId: seller._id,
      type: 'low_confidence',
      orderId: order._id,
      summary: `Order ${orderLabel(order)} for ${customer.name ?? customer.phone} may be outside your delivery areas: “${(address ?? '').slice(0, 120)}”. Check before sending it out.`,
      notify: true,
    })
  }

  let conversationState: Doc<'conversations'>['state'] = 'collecting'
  if (items.length === 0) {
    if (order.status === 'awaiting_confirmation') order = await transition(ctx, order, 'draft')
    state.replies.push(copy.askWhatToOrder(state.products.filter((p) => p.active && p.stock > 0)))
  } else if (!address) {
    if (order.status === 'awaiting_confirmation') order = await transition(ctx, order, 'draft')
    state.replies.push(copy.askAddress(order))
  } else {
    if (order.status === 'draft') order = await transition(ctx, order, 'awaiting_confirmation')
    state.replies.push(copy.confirm(order, usingSavedAddress, cashAllowed(seller)))
    conversationState = 'awaiting_confirmation'
  }

  state.order = order
  await ctx.db.patch(state.conversation._id, { state: conversationState, draftOrderId: order._id })
}

/**
 * Works out the receiver, digital address, map pin and delivery-area flag for
 * an order after a change. Returns the fields to save and any notes for the customer.
 */
function deliveryFields(
  state: State,
  previous: Doc<'orders'> | null,
  change: {
    location?: { lat: number; lng: number }
    recipient?: { name: string | null; phone: string | null }
    outsideArea?: boolean | null
  },
  address: string | undefined | null,
  addressChanged: boolean,
) {
  const notes: string[] = []
  const fields: Partial<Pick<Doc<'orders'>, 'location' | 'digitalAddress' | 'recipientName' | 'recipientPhone' | 'outsideDeliveryArea'>> = {}

  // A new typed address replaces an old map pin; a shared pin is kept.
  if (change.location) fields.location = change.location
  else if (addressChanged) fields.location = undefined

  const digital = address ? findDigitalAddress(address) : null
  fields.digitalAddress = digital ?? (addressChanged ? undefined : previous?.digitalAddress)

  if (change.recipient?.name) fields.recipientName = change.recipient.name
  if (change.recipient?.phone) {
    const phone = toE164Ghana(change.recipient.phone)
    if (phone === null) notes.push(copy.recipientPhoneUnreadable(change.recipient.name ?? previous?.recipientName ?? null))
    else if (phone !== state.customer.phone) fields.recipientPhone = phone
    else if (change.recipient.name) notes.push(copy.receiverIsBuyer())
  }

  let newlyOutside = false
  if (addressChanged) {
    const outside = Boolean(state.seller.deliveryAreas) && !change.location && change.outsideArea === true
    fields.outsideDeliveryArea = outside || undefined
    if (outside) {
      notes.push(copy.outsideDeliveryArea(state.seller.businessName, state.seller.deliveryAreas!))
      newlyOutside = previous?.outsideDeliveryArea !== true
    }
  }
  return { fields, notes, newlyOutside }
}

async function confirmOrder(ctx: MutationCtx, state: State, method: 'online' | 'cash') {
  const { seller, customer } = state
  const order = state.order
  if (order?.status === 'awaiting_payment') {
    state.replies.push(order.paymentUrl ? copy.payLink(order, order.paymentUrl) : copy.payLinkDelayed(seller.businessName))
    return
  }
  if (order?.status !== 'awaiting_confirmation') {
    state.replies.push(copy.nothingToConfirm(state.products.filter((p) => p.active && p.stock > 0)))
    return
  }

  // Check stock again: it may have changed since the summary went out.
  const byId = new Map(state.products.map((p) => [p._id as string, p]))
  const stillFine = order.items.every((i) => {
    const p = byId.get(i.productId)
    return p !== undefined && p.active && p.stock >= i.qty && p.pricePesewas === i.unitPricePesewas
  }) && (seller.deliveryFeePesewas ?? 0) === (order.deliveryFeePesewas ?? 0)
  if (!stillFine) {
    await updateBasket(ctx, state, { items: null, address: null, unmatched: [] })
    return
  }

  if (method === 'cash' && !cashAllowed(seller)) {
    state.replies.push(copy.cashNotAvailable(seller.businessName))
    return
  }

  // Stallo's fee is on the goods only. Delivery is charged at the seller's current rate.
  const fee = calculateFee(order.subtotalPesewas, sellerFeeConfig(seller))
  const deliveryFee = seller.deliveryFeePesewas ?? 0
  const terms = {
    feePesewas: fee,
    deliveryFeePesewas: deliveryFee,
    totalPesewas: order.subtotalPesewas + deliveryFee,
    paymentMethod: method,
    ...(method === 'cash' ? { cashDuePesewas: order.subtotalPesewas, cashStatus: 'due' as const } : {}),
  }
  if (order.address) await ctx.db.patch(customer._id, { lastAddress: order.address })
  await ctx.db.patch(state.conversation._id, { state: 'idle' })

  if (onlineAmount(terms) === 0) {
    // Cash on delivery with nothing to pay now: ready to prepare straight away.
    const ready = await transition(ctx, order, 'paid', { ...terms, note: 'Confirmed: cash on delivery' })
    state.order = ready
    await startFulfilment(ctx, ready, seller, customer)
    return
  }

  const awaiting = await transition(ctx, order, 'awaiting_payment', {
    ...terms,
    paymentStatus: 'pending',
    note: method === 'cash' ? 'Confirmed: delivery fee online, goods in cash' : 'Confirmed by the customer',
  })
  state.order = awaiting
  // The payment-link message is sent once Paystack gives us the link.
  await ctx.scheduler.runAfter(0, internal.payments.createLink, { orderId: awaiting._id })
}

async function finish(ctx: MutationCtx, state: State, inboundText: string) {
  const now = Date.now()
  const history = [
    ...(state.conversation.history ?? []),
    { from: 'customer' as const, text: inboundText.slice(0, 500), at: now },
    ...state.replies.map((text) => ({ from: 'stallo' as const, text: text.slice(0, 500), at: now })),
  ].slice(-HISTORY_LIMIT)
  await ctx.db.patch(state.conversation._id, { history, lastInboundAt: now })
  await queueInOrder(
    ctx,
    state.replies.map((text) => ({ sellerId: state.seller._id, to: state.customer.phone, text, orderId: state.order?._id })),
  )
}

export function describeLocation(location: { latitude: number; longitude: number; name?: string; address?: string }): string {
  const label = [location.name, location.address].filter(Boolean).join(', ')
  const pin = `https://maps.google.com/?q=${location.latitude},${location.longitude}`
  return label ? `${label} (${pin})` : pin
}
