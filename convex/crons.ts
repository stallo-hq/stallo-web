import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()

// Messages that weren't processed (e.g. the assistant was down) are retried; after 3 tries they go to Needs attention.
crons.interval('retry stuck WhatsApp messages', { minutes: 2 }, internal.inbound.retryStuck, {})

// Backup for Paystack's webhook: a paid order shows as paid within a minute even if the webhook is missed.
crons.interval('check unpaid payment links with Paystack', { minutes: 1 }, internal.payments.checkPending, {})

// 20:00 in Accra (Ghana is UTC+0 all year).
crons.daily('daily summary to sellers', { hourUTC: 20, minuteUTC: 0 }, internal.summary.sendDaily, {})

// 07:00 in Accra: the Stallo team's health report on Telegram.
crons.daily('daily health report to the team', { hourUTC: 7, minuteUTC: 0 }, internal.health.sendDaily, {})

export default crons
