import type { Doc } from '../_generated/dataModel'
import type { MutationCtx } from '../_generated/server'
import { formatGhanaPhone } from '../lib/phone'
import { queueMessage } from './outbound'

/**
 * Orders placed for someone else. The receiver hears about the order from the
 * moment it's paid to the end, by SMS (they may never have written to the
 * seller), and the buyer is told what happened at the receiver's end.
 */

/** The receiver, when it isn't the buyer. */
export function otherReceiver(order: Pick<Doc<'orders'>, 'recipientPhone'>, customer: Pick<Doc<'customers'>, 'phone'>): string | null {
  return order.recipientPhone && order.recipientPhone !== customer.phone ? order.recipientPhone : null
}

/** How the receiver knows the buyer: their name, or their number. */
export function buyerName(customer: Pick<Doc<'customers'>, 'name' | 'phone'>): string {
  return customer.name ?? formatGhanaPhone(customer.phone)
}

export async function textReceiver(
  ctx: MutationCtx,
  order: Pick<Doc<'orders'>, '_id' | 'sellerId'>,
  to: string,
  text: string,
): Promise<void> {
  await queueMessage(ctx, { sellerId: order.sellerId, orderId: order._id, to, text, via: 'sms' })
}
