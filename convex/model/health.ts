import { formatCedis } from '../lib/money'

/** The numbers in the team's daily health report, for the last 24 hours unless noted. */
export type HealthStats = {
  date: string
  sellers: { total: number; new: number; linked: number; notLinked: string[] }
  whatsappDrops: number
  orders: { created: number; paid: number; paidPesewas: number; feePesewas: number; unpaidOver24h: number }
  messages: { inbound: number; inboundFailed: number; inboundStuck: number; outboundFailed: number; sms: number }
  attention: { open: number; byType: Record<string, number> }
}

/** [one, many] */
const LABELS: Record<string, [string, string]> = {
  low_confidence: ['unclear message', 'unclear messages'],
  payment_failed: ['failed payment', 'failed payments'],
  delivery_failed: ['failed delivery', 'failed deliveries'],
  stock_problem: ['stock problem', 'stock problems'],
  processing_failed: ['message not processed', 'messages not processed'],
  refund_failed: ['failed refund', 'failed refunds'],
  message_failed: ['message not sent', 'messages not sent'],
  whatsapp_disconnected: ['WhatsApp unlinked', 'WhatsApp unlinked'],
  auto_reply_loop: ['chat paused (automatic replies)', 'chats paused (automatic replies)'],
}

/** Plain-text report, short enough to read on a phone. Problems first. */
export function formatHealthReport(s: HealthStats): string {
  const problems: string[] = []
  if (s.sellers.total > 0 && s.sellers.linked === 0) problems.push('No seller has WhatsApp linked, so no orders can come in.')
  if (s.whatsappDrops > 0) problems.push(`${s.whatsappDrops} WhatsApp link${s.whatsappDrops === 1 ? '' : 's'} dropped.`)
  if (s.messages.inboundStuck > 0) problems.push(`${s.messages.inboundStuck} customer message${s.messages.inboundStuck === 1 ? ' is' : 's are'} stuck waiting.`)
  if (s.messages.inboundFailed > 0) problems.push(`${s.messages.inboundFailed} customer message${s.messages.inboundFailed === 1 ? '' : 's'} failed.`)
  if (s.messages.outboundFailed > 0) problems.push(`${s.messages.outboundFailed} message${s.messages.outboundFailed === 1 ? '' : 's'} to customers or sellers failed to send.`)
  if (s.orders.unpaidOver24h > 0) problems.push(`${s.orders.unpaidOver24h} order${s.orders.unpaidOver24h === 1 ? '' : 's'} unpaid for over a day.`)

  const lines = [`Stallo daily health, ${s.date}`, '']
  lines.push(problems.length ? 'Needs a look:' : 'Nothing needs a look.')
  for (const p of problems) lines.push(`- ${p}`)

  lines.push('', 'Sellers')
  lines.push(`- ${s.sellers.total} in total, ${s.sellers.new} new`)
  lines.push(`- ${s.sellers.linked} with WhatsApp linked`)
  if (s.sellers.notLinked.length) {
    const shown = s.sellers.notLinked.slice(0, 8)
    const more = s.sellers.notLinked.length - shown.length
    lines.push(`- Not linked: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`)
  }

  lines.push('', 'Orders (last 24 hours)')
  lines.push(`- ${s.orders.created} new, ${s.orders.paid} paid`)
  lines.push(`- ${formatCedis(s.orders.paidPesewas)} paid, ${formatCedis(s.orders.feePesewas)} Stallo fees`)

  lines.push('', 'Messages (last 24 hours)')
  lines.push(`- ${s.messages.inbound} from customers, ${s.messages.sms} SMS sent`)

  lines.push('', `Needs attention: ${s.attention.open} open`)
  for (const [type, n] of Object.entries(s.attention.byType).sort((a, b) => b[1] - a[1])) {
    const label = LABELS[type]
    lines.push(`- ${n} ${label ? label[n === 1 ? 0 : 1] : type}`)
  }
  return lines.join('\n')
}
