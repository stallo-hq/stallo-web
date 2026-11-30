import type { Doc } from '../_generated/dataModel'
import { formatCedis } from '../lib/money'
import { formatGhanaPhone } from '../lib/phone'
import { formatTime } from '../lib/time'
import { orderLabel } from './orders'

/**
 * Every message Stallo writes to customers, riders and sellers, in one place.
 * Short, plain English, no emoji (CLAUDE.md §6.3). Prices always come from the
 * order, never from the assistant.
 */

type Product = Pick<Doc<'products'>, 'name' | 'pricePesewas'>
type Order = Pick<Doc<'orders'>, '_id' | 'number' | 'items' | 'subtotalPesewas' | 'totalPesewas' | 'address'> &
  Partial<
    Pick<
      Doc<'orders'>,
      'recipientName' | 'recipientPhone' | 'location' | 'digitalAddress' | 'deliveryFeePesewas' | 'paymentMethod' | 'cashDuePesewas'
    >
  >

/** For cash orders: what the rider collects. */
function cashLine(order: Order): string {
  return order.paymentMethod === 'cash' && order.cashDuePesewas ? `Please have ${formatCedis(order.cashDuePesewas)} ready in cash for the rider.` : ''
}

/** "Ama (024 123 4567)", "Ama", "024 123 4567", or null when the buyer receives it. */
export function receiverLabel(order: Pick<Order, 'recipientName' | 'recipientPhone'>): string | null {
  const phone = order.recipientPhone ? formatGhanaPhone(order.recipientPhone) : null
  if (order.recipientName && phone) return `${order.recipientName} (${phone})`
  return order.recipientName ?? phone
}

export function catalogue(products: Product[], limit = 12): string {
  if (products.length === 0) return ''
  const lines = products.slice(0, limit).map((p) => `- ${p.name}: ${formatCedis(p.pricePesewas)}`)
  if (products.length > limit) lines.push(`…and ${products.length - limit} more`)
  return lines.join('\n')
}

export const copy = {
  welcome(business: string, products: Product[]) {
    const list = catalogue(products)
    return list
      ? `Hello, welcome to ${business}. What would you like to order?\n\n${list}`
      : `Hello, welcome to ${business}. What would you like to order?`
  },

  askWhatToOrder(products: Product[]) {
    const list = catalogue(products)
    return list ? `What would you like to order? Here is what we have:\n\n${list}` : 'What would you like to order?'
  },

  holding(business: string) {
    return `Thanks for your message. Someone from ${business} will reply shortly.`
  },

  pictureMatched(product: Product) {
    return `That looks like our ${product.name} (${formatCedis(product.pricePesewas)}). I've added 1 to your order.`
  },

  pictureChoose(products: Product[]) {
    const lines = products.map((p, i) => `${i + 1}. ${p.name}: ${formatCedis(p.pricePesewas)}`).join('\n')
    return `Is it one of these?\n\n${lines}\n\nReply with the name of the one you want.`
  },

  pictureSoldOut(product: Product) {
    return `That looks like our ${product.name}, but it's sold out right now.`
  },

  pictureNoMatch(business: string, products: Product[]) {
    const list = catalogue(products)
    return list
      ? `Thanks for the picture. I couldn't find that exact item, so someone from ${business} will check and reply. Here is what we have:\n\n${list}`
      : `Thanks for the picture. Someone from ${business} will check and reply shortly.`
  },

  pictureReceived(business: string) {
    return `Thanks for the picture. Someone from ${business} will look at it and reply shortly.`
  },

  unsupportedMedia(business: string) {
    return `Thanks. I can only read text messages here, so someone from ${business} will look at this and reply shortly.`
  },

  orderLines(order: Order) {
    const lines = order.items.map((i) => `${i.qty} × ${i.name} — ${formatCedis(i.unitPricePesewas * i.qty)}`)
    const delivery = order.deliveryFeePesewas ?? 0
    if (delivery > 0) lines.push(`Delivery — ${formatCedis(delivery)}`)
    return `${lines.join('\n')}\nTotal: ${formatCedis(order.subtotalPesewas + delivery)}`
  },

  askAddress(order: Order) {
    return `Here is your order:\n\n${copy.orderLines(order)}\n\nWhere should we deliver it? You can type the address or share your location.`
  },

  confirm(order: Order, usingSavedAddress: boolean, cashOffered = false) {
    const lines = [`Delivery to: ${order.address}`]
    const receiver = receiverLabel(order)
    if (receiver) lines.push(`Receiver: ${receiver}`)
    if (usingSavedAddress) lines.push('(Reply with a new address to change it.)')
    const pinTip =
      !order.location && !order.digitalAddress
        ? '\n\nTo help the rider find the place, you can also share the location pin (tap + or the clip icon, then Location) or a Ghana Post digital address like GA-123-4567.'
        : ''
    const delivery = order.deliveryFeePesewas ?? 0
    const ask = cashOffered
      ? `Reply YES to pay now with mobile money or card, or CASH to pay the rider when it arrives.${
          delivery > 0
            ? ` With cash, you pay the ${formatCedis(delivery)} delivery fee now and ${formatCedis(order.subtotalPesewas)} to the rider.`
            : ''
        } You can also tell me what to change.`
      : 'Reply YES to confirm, or tell me what to change.'
    return `Please confirm your order:\n\n${copy.orderLines(order)}\n${lines.join('\n')}${pinTip}\n\n${ask}`
  },

  cashNotAvailable(business: string) {
    return `Sorry, ${business} can only take payment online for this order. Reply YES to get your payment link.`
  },

  cashConfirmed(order: Order, business: string) {
    return `Thank you. Order ${orderLabel(order)} is confirmed. ${cashLine(order)} ${business} will let you know when it's on the way.`
  },

  /** Read a new receiver number back before a paid order is changed. */
  confirmNewReceiver(order: Pick<Doc<'orders'>, 'number' | '_id'>, name: string | null, phone: string, address: string | null) {
    const who = name ? `${name} on ${formatGhanaPhone(phone)}` : formatGhanaPhone(phone)
    return `Send order ${orderLabel(order)} to ${who}${address ? ` at ${address}` : ''}? Reply yes to confirm, or send the right number.`
  },

  /** A message about an order that was delivered already. */
  alreadyDelivered(order: Order, at: number, open: Pick<Doc<'orders'>, 'number' | '_id' | 'status'> | null) {
    const to = receiverLabel(order)
    const other = open
      ? ` You also have order ${orderLabel(open)} ${open.status === 'delivery_failed' ? 'waiting to be delivered again' : 'on its way'}. If you meant that one, say "order ${orderLabel(open)}" and what to change.`
      : ''
    return `Order ${orderLabel(order)} was delivered${to ? ` to ${to}` : ''} at ${formatTime(at)}, so it can't be changed now.${other}`
  },

  pendingChangeDropped(order: Pick<Doc<'orders'>, 'number' | '_id'>) {
    return `Okay, I haven't changed order ${orderLabel(order)}.`
  },

  receiverIsBuyer() {
    return `That's your own number, so the delivery code will come to you.`
  },

  recipientPhoneUnreadable(name: string | null) {
    return `I couldn't read ${name ? `${name}'s` : 'the receiver’s'} phone number. Please send it like 024 123 4567.`
  },

  outsideDeliveryArea(business: string, areas: string) {
    return `Note: ${business} usually delivers to ${areas}. They will check whether they can reach this address and let you know.`
  },

  unavailable(names: string[]) {
    return names.length === 1
      ? `Sorry, ${names[0]} is not available right now.`
      : `Sorry, these are not available right now: ${names.join(', ')}.`
  },

  limitedStock(name: string, stock: number) {
    return `We only have ${stock} ${name} left, so I've put ${stock} in your order.`
  },

  payLink(order: Order, url: string) {
    if (order.paymentMethod === 'cash') {
      return `Thank you. To confirm order ${orderLabel(order)}, pay the ${formatCedis(order.deliveryFeePesewas ?? 0)} delivery fee here with mobile money or card:\n${url}\n\nThen pay ${formatCedis(order.cashDuePesewas ?? 0)} in cash to the rider when your order arrives.`
    }
    return `Thank you. Your order ${orderLabel(order)} comes to ${formatCedis(order.totalPesewas)}.\n\nPay here with mobile money or card:\n${url}\n\nWe'll start on it as soon as payment comes through.`
  },

  payLinkDelayed(business: string) {
    return `Thank you. ${business} will send your payment link shortly.`
  },

  paid(order: Order, business: string) {
    if (order.paymentMethod === 'cash') {
      return `Delivery fee received for order ${orderLabel(order)}. Thank you. ${cashLine(order)} ${business} will let you know when it's on the way.`
    }
    return `Payment received for order ${orderLabel(order)}. Thank you. ${business} will let you know when it's on the way.`
  },

  cancelledByCustomer() {
    return `Okay, I've cancelled that order. Message us any time to order again.`
  },

  /** A message about an order that is already paid: only the seller can act on it. */
  aboutPaidOrder(order: Pick<Doc<'orders'>, 'number' | '_id'>, business: string) {
    return `Thanks. I've passed your message about order ${orderLabel(order)} to ${business}. They will reply to you shortly.`
  },

  /** "Where is my order?" answered from the order itself. */
  orderStatus(business: string, order: Order & Pick<Doc<'orders'>, 'status'>, riderName: string | null) {
    if (order.status === 'dispatched') {
      return `Order ${orderLabel(order)} is on the way${riderName ? ` with ${riderName}` : ''}. Give the rider your delivery code when it arrives. If you need the code again, reply "code".`
    }
    if (order.status === 'delivery_failed') {
      return `The rider couldn't deliver order ${orderLabel(order)}. ${business} will contact you to arrange it.`
    }
    return `Order ${orderLabel(order)} is paid and ${business} is getting it ready. You'll get your delivery code when it's on the way.`
  },

  /** They want to change where a paid order goes, but didn't say to what yet. */
  askChangeDetails(order: Order) {
    return `Sure. Send the new address, or the name and phone number of the person receiving it, and I'll update order ${orderLabel(order)}.`
  },

  /** A paid order's address or receiver was changed. */
  orderChanged(order: Order, { rider, newCode }: { rider: boolean; newCode: 'receiver' | 'buyer' | null }) {
    const receiver = receiverLabel(order)
    const to = receiver ? `to ${receiver}${order.address ? ` at ${order.address}` : ''}` : `to ${order.address ?? 'the new address'}`
    const riderLine = rider ? ' I have told the rider.' : ''
    const code =
      newCode === 'receiver'
        ? ` ${order.recipientName ?? 'The receiver'} will get a new delivery code by SMS, and the old code no longer works.`
        : newCode === 'buyer'
          ? ' Your new delivery code follows, and the old code no longer works.'
          : ''
    return `Done. Order ${orderLabel(order)} will now go ${to}.${riderLine}${code}`
  },

  /** "Thank you" and the like while a paid order is on its way. */
  paidOrderThanks(order: Pick<Doc<'orders'>, 'number' | '_id'>) {
    return `You're welcome. We'll keep you posted on order ${orderLabel(order)}.`
  },

  /** The order is already out and was changed once: anything more goes through the seller. */
  changeNeedsSeller(order: Order, business: string) {
    return `Order ${orderLabel(order)} is already with the rider and was changed once, so I've passed this to ${business}. They will reply to you shortly.`
  },

  nothingToCancel() {
    return `No problem. Message us any time you'd like to order.`
  },

  nothingToConfirm(products: Product[]) {
    return copy.askWhatToOrder(products)
  },

  // Delivery

  /**
   * To the buyer. When someone else receives the order, the buyer still gets the
   * code (the receiver may have no number, or the SMS may not arrive).
   */
  deliveryPin(business: string, order: Order, riderName: string, pin: string, receiver: { name: string; texted: boolean } | null = null) {
    const cash = cashLine(order)
    const cashText = cash ? ` ${cash}` : ''
    if (receiver) {
      const code = receiver.texted
        ? `${receiver.name} has the delivery code by SMS. If it didn't arrive, the code is ${pin}.`
        : `The delivery code is ${pin}. Share it with ${receiver.name}.`
      return `Your order ${orderLabel(order)} from ${business} is on the way to ${receiver.name} with ${riderName}.${cashText}\n\n${code} It goes to the rider only once ${receiver.name} has the order.`
    }
    return `Your order ${orderLabel(order)} from ${business} is on the way with ${riderName}.${cashText}\n\nYour delivery code is ${pin}. Give it to the rider only when you have your order.`
  },

  /** SMS to the person receiving an order someone else placed. */
  recipientPin(business: string, order: Order, buyer: string, riderName: string, pin: string) {
    const hello = order.recipientName ? `Hello ${order.recipientName}. ` : ''
    return `${hello}${buyer} ordered from ${business} for you (order ${orderLabel(order)}). ${riderName} is bringing it. Your delivery code is ${pin}. Give it to the rider only when you have the order.`
  },

  delivered(business: string, order: Order) {
    const receiver = receiverLabel(order)
    return `Your order ${orderLabel(order)} from ${business} has been delivered${receiver ? ` to ${receiver}` : ''}. Thank you for buying from us.`
  },

  deliveryFailed(business: string, order: Order) {
    const receiver = receiverLabel(order)
    return `We couldn't complete delivery of order ${orderLabel(order)}${receiver ? ` to ${receiver}` : ''} today. ${business} will contact you to arrange it.`
  },

  // Receiver of an order placed for them (SMS)

  receiverExpecting(business: string, order: Order, buyer: string) {
    const hello = order.recipientName ? `Hello ${order.recipientName}. ` : ''
    return `${hello}${buyer} has ordered from ${business} for you (order ${orderLabel(order)}). You'll get a delivery code by SMS when it's on the way.`
  },

  receiverNoLonger(business: string, order: Order, buyer: string) {
    return `Order ${orderLabel(order)} from ${business} is no longer coming to you: ${buyer} changed who receives it. Any delivery code you got for it no longer works.`
  },

  receiverDeliveryFailed(business: string, order: Order, buyer: string) {
    return `We couldn't deliver order ${orderLabel(order)} from ${business} to you today. ${business} will arrange it with ${buyer}.`
  },

  receiverCancelled(business: string, order: Order) {
    return `Order ${orderLabel(order)} from ${business} that was coming to you has been cancelled. Any delivery code you got for it no longer works.`
  },

  cancelledBySeller(business: string, order: Order, refunded: boolean) {
    return refunded
      ? `${business} has cancelled order ${orderLabel(order)}. Your payment is being refunded.`
      : `${business} has cancelled order ${orderLabel(order)}.`
  },

  riderJob(business: string, order: Order, customer: string, link: string, riderFee?: { pesewas: number; fromCash: boolean }) {
    const money = [
      order.paymentMethod === 'cash' && order.cashDuePesewas ? `Collect ${formatCedis(order.cashDuePesewas)} in cash.` : '',
      riderFee && riderFee.pesewas > 0
        ? riderFee.fromCash
          ? `Your fee: ${formatCedis(riderFee.pesewas)}, kept from the cash. Give ${formatCedis((order.cashDuePesewas ?? 0) - riderFee.pesewas)} to ${business}.`
          : `Your fee: ${formatCedis(riderFee.pesewas)}, paid by ${business}.`
        : '',
    ]
      .filter(Boolean)
      .join(' ')
    return copy.riderJobBase(business, order, customer, link) + (money ? `\n\n${money}` : '')
  },

  riderJobBase(business: string, order: Order, customer: string, link: string) {
    const receiver = receiverLabel(order)
    const who = receiver ? `Deliver to: ${receiver}\nOrdered by: ${customer}` : `Customer: ${customer}`
    const digital = order.digitalAddress ? `\nDigital address: ${order.digitalAddress}` : ''
    return `New delivery for ${business}: order ${orderLabel(order)}.\n${who}\nAddress: ${order.address ?? 'ask the customer'}${digital}\n\nOpen this page for details and to confirm delivery:\n${link}\n\nWhen you hand over the order, ask for the 4-digit delivery code and enter it on that page.`
  },

  /** SMS to the rider when the customer changes where the order goes. */
  riderOrderChanged(business: string, order: Order) {
    const receiver = receiverLabel(order)
    const who = receiver ? `\nDeliver to: ${receiver}` : ''
    const digital = order.digitalAddress ? `\nDigital address: ${order.digitalAddress}` : ''
    return `Change for order ${orderLabel(order)} from ${business}.${who}\nAddress: ${order.address ?? 'ask the customer'}${digital}\n\nThe delivery link you have shows the new details.`
  },

  riderDelivered(order: Order) {
    return `Code accepted. Order ${orderLabel(order)} is marked delivered. Thank you.`
  },

  riderWrongPin(attemptsLeft: number) {
    return attemptsLeft > 0
      ? `That code isn't right. Check it with the customer and try again (${attemptsLeft} ${attemptsLeft === 1 ? 'try' : 'tries'} left).`
      : `That code isn't right and there are no tries left. The seller has been told.`
  },

  // To the seller, by SMS (Stallo has no number of its own on WhatsApp). Keep these short: 1 SMS part where possible.

  sellerOrderPaid(order: Order, items: string, amount: string) {
    return `Stallo: order ${orderLabel(order)} is paid (${amount}). ${items}. Open your dashboard to send it out. Paystack pays you, usually next business day.`
  },

  sellerAttention(summary: string) {
    return `Stallo: ${summary.slice(0, 200)}`
  },

  sellerDailySummary(business: string, stats: { orders: number; paid: string; toDeliver: number; attention: number }) {
    return `Stallo, ${business} today: ${stats.orders} orders, ${stats.paid} paid, ${stats.toDeliver} to deliver, ${stats.attention} need attention.`
  },

  sellerWhatsAppDisconnected(business: string, loggedOut = false) {
    if (loggedOut) {
      return `Stallo: WhatsApp logged Stallo out of ${business}. This happens after an account change, like connecting the number to Facebook. Open Settings > WhatsApp to link it again.`
    }
    return `Stallo: WhatsApp for ${business} was unlinked, so Stallo can't read or reply to orders. Open Settings > WhatsApp to link it again.`
  },
}
