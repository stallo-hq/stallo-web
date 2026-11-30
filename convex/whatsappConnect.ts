import { ConvexError, v } from 'convex/values'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import { action, internalAction, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from './_generated/server'
import {
  EvolutionError,
  connectionState,
  createInstance,
  evolutionConfigured,
  removeInstance,
  setWebhook,
} from './integrations/evolution'
import { toE164, toE164Ghana } from './lib/phone'
import { textSeller } from './model/alerts'
import { raiseAttention } from './model/attention'
import { requireSeller } from './model/auth'
import { copy } from './model/copy'

/**
 * Linking a seller's WhatsApp (ADR 0002). Each seller gets one session on our
 * Evolution API server. The seller scans a QR code with WhatsApp > Linked devices;
 * Evolution then reports the session state and new QR codes to /evolution/webhook.
 *
 * Session guard: while a session is starting or showing a QR code, Stallo won't
 * restart it or ask for a new code for START_COOLDOWN_MS. Rapid relinking is one
 * of the things WhatsApp watches for.
 */

export const START_COOLDOWN_MS = 60 * 1000
/** The seller sees each QR code for about this long before Evolution sends a fresh one. */
const QR_FRESH_MS = 60 * 1000

function webhookUrl(): string {
  const site = process.env.CONVEX_SITE_URL
  if (!site) throw new EvolutionError('not_configured', 'CONVEX_SITE_URL is not available')
  return `${site.replace(/\/$/, '')}/evolution/webhook`
}

function friendly(error: unknown): ConvexError<string> {
  if (error instanceof ConvexError) return error as ConvexError<string>
  if (error instanceof EvolutionError) {
    if (error.kind === 'not_configured') return new ConvexError('WhatsApp linking isn’t set up on Stallo yet. Please try again later.')
    if (error.kind === 'temporary') return new ConvexError('Stallo’s WhatsApp server isn’t responding. Please try again in a minute.')
    return new ConvexError(`WhatsApp said: ${error.message}`)
  }
  return new ConvexError('Something went wrong linking WhatsApp. Please try again.')
}

function newInstanceName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return `stallo-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

async function sessionFor(ctx: { db: QueryCtx['db'] }, seller: Pick<Doc<'sellers'>, '_id'>) {
  return await ctx.db
    .query('whatsappSessions')
    .withIndex('by_seller', (q) => q.eq('sellerId', seller._id))
    .unique()
}

async function sessionByInstance(ctx: MutationCtx, instance: string) {
  const session = await ctx.db
    .query('whatsappSessions')
    .withIndex('by_instance', (q) => q.eq('instance', instance))
    .unique()
  const seller = session ? await ctx.db.get(session.sellerId) : null
  return session && seller && seller.whatsappInstance === instance ? { session, seller } : null
}

/** Seller: what the WhatsApp settings page shows. Updates live as the phone scans the code. */
export const status = query({
  args: {},
  returns: v.object({
    available: v.boolean(),
    /** Whether "Use phone number" is offered (see `pairingEnabled`). */
    pairingAvailable: v.boolean(),
    state: v.union(v.literal('none'), v.literal('connecting'), v.literal('open'), v.literal('close')),
    qr: v.union(v.string(), v.null()),
    /** Set when linking by phone number: the code to type, and the number it's for. */
    pairingCode: v.union(v.string(), v.null()),
    pairingPhone: v.union(v.string(), v.null()),
    phone: v.union(v.string(), v.null()),
    error: v.union(v.string(), v.null()),
    /** The last link ended because WhatsApp logged Stallo out (an account or security change). */
    loggedOut: v.boolean(),
    canStartAt: v.number(),
  }),
  handler: async (ctx) => {
    const seller = await requireSeller(ctx)
    const session = await sessionFor(ctx, seller)
    const now = Date.now()
    const fresh = session?.state === 'connecting' && session.qrUpdatedAt !== undefined && now - session.qrUpdatedAt < QR_FRESH_MS * 2
    const pairing = session?.state === 'connecting' ? session.pairingPhone : undefined
    return {
      available: evolutionConfigured(),
      pairingAvailable: pairingEnabled(),
      state: seller.whatsappConnectedAt !== undefined ? ('open' as const) : (session?.state ?? ('none' as const)),
      qr: fresh && session.qr ? session.qr : null,
      pairingCode: fresh && session.pairingCode ? session.pairingCode : null,
      pairingPhone: pairing ?? null,
      phone: seller.whatsappDisplayPhone ?? null,
      error: session?.error ?? null,
      loggedOut: seller.whatsappConnectedAt === undefined && session?.state === 'close' && session.closeReason === LOGGED_OUT,
      canStartAt: session?.state === 'connecting' ? session.startedAt + START_COOLDOWN_MS : 0,
    }
  },
})

/**
 * Claims a (re)start for the caller's session. Atomic, so two clicks can't start twice.
 * Returns the seller's current server session, if any; it stays theirs until `switchInstance`.
 */
export const beginStart = internalMutation({
  args: { instance: v.string(), pairingPhone: v.optional(v.string()) },
  returns: v.object({ previous: v.union(v.string(), v.null()) }),
  handler: async (ctx, { instance, pairingPhone }) => {
    const seller = await requireSeller(ctx)
    if (seller.whatsappConnectedAt !== undefined) throw new ConvexError('WhatsApp is already linked.')
    const session = await sessionFor(ctx, seller)
    const now = Date.now()
    if (session?.state === 'connecting' && now - session.startedAt < START_COOLDOWN_MS) {
      throw new ConvexError('A code is already on its way. Use it, or wait a minute before asking for a new one.')
    }
    const previous = seller.whatsappInstance ?? null
    const fields = {
      state: 'connecting' as const,
      startedAt: now,
      qr: undefined,
      qrUpdatedAt: undefined,
      pairingPhone,
      pairingCode: undefined,
      error: undefined,
    }
    // A first link goes straight onto the new session; a relink keeps the old one until `switchInstance`.
    if (previous === null) await ctx.db.patch(seller._id, { whatsappInstance: instance })
    const current = previous ?? instance
    if (session) await ctx.db.patch(session._id, { instance: current, ...fields })
    else await ctx.db.insert('whatsappSessions', { sellerId: seller._id, instance: current, ...fields })
    return { previous }
  },
})

/**
 * Moves the caller to a brand-new server session. Each new code gets a fresh session: asking an
 * old one that is stuck mid-link for a code can hand back one that has already expired.
 */
export const switchInstance = internalMutation({
  args: { instance: v.string() },
  returns: v.null(),
  handler: async (ctx, { instance }) => {
    const seller = await requireSeller(ctx)
    const session = await sessionFor(ctx, seller)
    await ctx.db.patch(seller._id, { whatsappInstance: instance })
    if (session) await ctx.db.patch(session._id, { instance })
    return null
  },
})

export const failStart = internalMutation({
  args: { instance: v.string(), error: v.string() },
  returns: v.null(),
  handler: async (ctx, { instance, error }) => {
    const found = await sessionByInstance(ctx, instance)
    if (found && found.session.state === 'connecting') {
      await ctx.db.patch(found.session._id, { state: 'close', error: error.slice(0, 300), qr: undefined })
    }
    return null
  },
})

/**
 * Seller: show a code to link WhatsApp. Without `phone`, a QR code to scan. With `phone`
 * (the WhatsApp number, for sellers who only have that one phone and can't scan their own
 * screen), an 8-character code to type in WhatsApp instead. New codes arrive through the webhook.
 */
export const start = action({
  args: { phone: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (!evolutionConfigured()) throw new ConvexError('WhatsApp linking isn’t set up on Stallo yet. Please try again later.')
    let pairingPhone: string | undefined
    if (args.phone !== undefined) {
      if (!pairingEnabled()) throw new ConvexError('Linking by phone number isn’t available yet. Scan the QR code from a computer instead.')
      pairingPhone = toE164Ghana(args.phone) ?? undefined
      if (!pairingPhone) throw new ConvexError('Enter your WhatsApp number, for example 024 123 4567.')
    }
    const instance = newInstanceName()
    const { previous } = await ctx.runMutation(internal.whatsappConnect.beginStart, { instance, pairingPhone })
    let current = previous ?? instance
    try {
      const url = webhookUrl()
      if (previous) {
        // Still linked on the server (Stallo missed the news): nothing to scan.
        const state = await connectionState(previous).catch((error: unknown) => {
          if (error instanceof EvolutionError && error.kind === 'not_found') return 'close' as const
          throw error
        })
        if (state === 'open') {
          await setWebhook(previous, url)
          await ctx.runMutation(internal.whatsappConnect.onConnection, { instance: previous, state: 'open' })
          return null
        }
        await ctx.runMutation(internal.whatsappConnect.switchInstance, { instance })
        current = instance
        await ctx.scheduler.runAfter(0, internal.whatsappConnect.unlink, { instance: previous })
      }
      const code = await createInstance(instance, url, pairingPhone?.replace(/^\+/, ''))
      if (code.qr || code.pairingCode) await ctx.runMutation(internal.whatsappConnect.onQr, { instance, ...code })
      return null
    } catch (error) {
      const message = friendly(error)
      await ctx.runMutation(internal.whatsappConnect.failStart, { instance: current, error: String(message.data) })
      throw message
    }
  },
})

const EXPIRED = 'The code expired before it was used. Ask for a new one.'
const REFUSED = 'WhatsApp didn’t accept the link. Get a new code and try again.'

/**
 * Linking by phone number (pairing code). Off unless WHATSAPP_PAIRING_CODE=true in Convex env:
 * Evolution 2.3.7's WhatsApp library (Baileys 7.0.0-rc.9) crashes on WhatsApp's pairing reply
 * ("Invalid buffer", Baileys #2600) and the link is refused. Switch on after upgrading to a fixed version.
 */
function pairingEnabled(): boolean {
  return process.env.WHATSAPP_PAIRING_CODE === 'true'
}

/** Webhook: a new code for a session that's waiting to be linked. */
export const onQr = internalMutation({
  args: { instance: v.string(), qr: v.union(v.string(), v.null()), pairingCode: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, { instance, qr, pairingCode }) => {
    const found = await sessionByInstance(ctx, instance)
    if (!found || found.seller.whatsappConnectedAt !== undefined) return null
    const { session } = found
    if (qr === null && !pairingCode) {
      await ctx.db.patch(session._id, { state: 'close', qr: undefined, pairingCode: undefined, error: EXPIRED })
      return null
    }
    await ctx.db.patch(session._id, {
      state: 'connecting',
      qr: qr ?? undefined,
      // Each fresh code replaces the last; keep the old one only if this update didn't carry one.
      pairingCode: session.pairingPhone ? (pairingCode ?? session.pairingCode) : undefined,
      qrUpdatedAt: Date.now(),
      error: undefined,
    })
    return null
  },
})

/** Disconnect reasons after which WhatsApp won't reconnect by itself (logged out, banned…). */
const FINAL_DISCONNECTS = new Set([401, 402, 403, 406])
/** How long a dropped link gets to come back by itself before the seller is told. */
export const DROP_GRACE_MS = 3 * 60 * 1000
const DROP_CHECKS = 3

/** WhatsApp's code for "this device was logged out" (an account or security change, a ban). */
export const LOGGED_OUT = 401

/** The link is really gone: say so in the dashboard and by SMS. */
async function markUnlinked(ctx: MutationCtx, seller: Doc<'sellers'>, reason?: number) {
  if (seller.whatsappConnectedAt === undefined) return
  console.info(`WhatsApp unlinked for seller ${seller._id}, reason ${reason ?? 'unknown'}`)
  const loggedOut = reason === LOGGED_OUT
  await ctx.db.patch(seller._id, { whatsappConnectedAt: undefined })
  await raiseAttention(ctx, {
    sellerId: seller._id,
    type: 'whatsapp_disconnected',
    summary: loggedOut
      ? 'WhatsApp logged Stallo out. This happens after an account change, like connecting the number to Facebook or changing security settings. Link it again under Settings > WhatsApp.'
      : 'WhatsApp was unlinked, so Stallo can’t read or reply to messages. Link it again under Settings > WhatsApp.',
  })
  await textSeller(ctx, seller, copy.sellerWhatsAppDisconnected(seller.businessName, loggedOut))
}

/** Webhook (and `start`): the session's state changed. */
export const onConnection = internalMutation({
  args: {
    instance: v.string(),
    state: v.union(v.literal('open'), v.literal('connecting'), v.literal('close'), v.literal('refused')),
    phone: v.optional(v.string()),
    statusReason: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { instance, state, phone, statusReason }) => {
    const found = await sessionByInstance(ctx, instance)
    if (!found) return null
    const { session, seller } = found

    if (state === 'open') {
      const e164 = phone ? toE164(phone) : seller.whatsappDisplayPhone
      if (e164) {
        const other = await ctx.db
          .query('sellers')
          .withIndex('by_whatsapp_display_phone', (q) => q.eq('whatsappDisplayPhone', e164))
          .take(5)
        if (other.some((s) => s._id !== seller._id && s.whatsappConnectedAt !== undefined)) {
          await ctx.db.patch(session._id, { state: 'close', qr: undefined, error: 'This WhatsApp number is already linked to another business on Stallo.' })
          await ctx.scheduler.runAfter(0, internal.whatsappConnect.unlink, { instance })
          return null
        }
      }
      await ctx.db.patch(session._id, { state: 'open', qr: undefined, pairingCode: undefined, error: undefined, closeReason: undefined, closedAt: undefined })
      if (seller.whatsappConnectedAt === undefined) {
        await ctx.db.patch(seller._id, {
          whatsappDisplayPhone: e164,
          whatsappConnectedAt: Date.now(),
          onboarding: seller.paystackSubaccountCode ? 'done' : 'payouts',
        })
      }
      return null
    }

    if (state === 'connecting') {
      if (seller.whatsappConnectedAt === undefined && session.state !== 'connecting') {
        await ctx.db.patch(session._id, { state: 'connecting' })
      }
      return null
    }

    // A linked phone dropped for a moment (network, server restart): WhatsApp reconnects by
    // itself, so check back before raising the alarm.
    if (state === 'close' && seller.whatsappConnectedAt !== undefined && !(statusReason !== undefined && FINAL_DISCONNECTS.has(statusReason))) {
      await ctx.db.patch(session._id, { closeReason: statusReason, closedAt: Date.now() })
      await ctx.scheduler.runAfter(DROP_GRACE_MS, internal.whatsappConnect.confirmDrop, { instance, check: 1 })
      return null
    }

    // Logged out, or refused (too many unused codes)
    await ctx.db.patch(session._id, {
      state: 'close',
      qr: undefined,
      pairingCode: undefined,
      closedAt: Date.now(),
      closeReason: statusReason,
      ...(state === 'refused'
        ? { error: EXPIRED }
        : seller.whatsappConnectedAt === undefined && statusReason !== undefined && FINAL_DISCONNECTS.has(statusReason)
          ? { error: REFUSED }
          : {}),
    })
    await markUnlinked(ctx, seller, statusReason)
    return null
  },
})

/** A few minutes after a linked phone dropped: is it back? If not, tell the seller. */
export const confirmDrop = internalAction({
  args: { instance: v.string(), check: v.number() },
  returns: v.null(),
  handler: async (ctx, { instance, check }): Promise<null> => {
    let state: 'open' | 'connecting' | 'close'
    try {
      state = await connectionState(instance)
    } catch (error) {
      const unreachable = error instanceof EvolutionError && error.kind === 'temporary'
      if (unreachable && check < DROP_CHECKS) {
        // Our WhatsApp server may be restarting; give it a little longer.
        await ctx.scheduler.runAfter(DROP_GRACE_MS, internal.whatsappConnect.confirmDrop, { instance, check: check + 1 })
        return null
      }
      state = 'close'
    }
    if (state !== 'open') await ctx.runMutation(internal.whatsappConnect.dropped, { instance })
    return null
  },
})

export const dropped = internalMutation({
  args: { instance: v.string() },
  returns: v.null(),
  handler: async (ctx, { instance }) => {
    const found = await sessionByInstance(ctx, instance)
    if (!found) return null
    await ctx.db.patch(found.session._id, { state: 'close', qr: undefined, pairingCode: undefined })
    await markUnlinked(ctx, found.seller, found.session.closeReason)
    return null
  },
})

/** Removes a session from the Evolution server (logout, then delete). */
export const unlink = internalAction({
  args: { instance: v.string() },
  returns: v.null(),
  handler: async (_ctx, { instance }) => {
    try {
      await removeInstance(instance)
    } catch (error) {
      console.error('Could not remove WhatsApp session', instance, error instanceof Error ? error.message : error)
    }
    return null
  },
})

export const allInstances = internalQuery({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx) => {
    const sessions = await ctx.db.query('whatsappSessions').take(5000)
    return sessions.map((s) => s.instance)
  },
})

/**
 * Stallo team: re-registers every session's webhook, e.g. after changing
 * EVOLUTION_WEBHOOK_SECRET or the Convex site URL.
 * Run: npx convex run whatsappConnect:refreshWebhooks
 */
export const refreshWebhooks = internalAction({
  args: {},
  returns: v.object({ updated: v.number(), failed: v.array(v.string()) }),
  handler: async (ctx): Promise<{ updated: number; failed: string[] }> => {
    const url = webhookUrl()
    const failed: string[] = []
    let updated = 0
    for (const instance of await ctx.runQuery(internal.whatsappConnect.allInstances, {})) {
      try {
        await setWebhook(instance, url)
        updated++
      } catch (error) {
        failed.push(`${instance}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { updated, failed }
  },
})

export const callerInstance = internalQuery({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => (await requireSeller(ctx)).whatsappInstance ?? null,
})

/**
 * The seller is unlinking on purpose: mark them unlinked first, so the "session closed"
 * news that logging out triggers doesn't alert them as if WhatsApp had dropped.
 */
export const beginDisconnect = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const seller = await requireSeller(ctx)
    if (seller.whatsappConnectedAt !== undefined) await ctx.db.patch(seller._id, { whatsappConnectedAt: undefined })
    return null
  },
})

export const clear = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const seller = await requireSeller(ctx)
    await ctx.db.patch(seller._id, { whatsappInstance: undefined, whatsappDisplayPhone: undefined, whatsappConnectedAt: undefined })
    const session = await sessionFor(ctx, seller)
    if (session) await ctx.db.delete(session._id)
    return null
  },
})

/** Seller: unlink WhatsApp. Stallo stops reading and replying; orders are kept. */
export const disconnect = action({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const instance = await ctx.runQuery(internal.whatsappConnect.callerInstance, {})
    await ctx.runMutation(internal.whatsappConnect.beginDisconnect, {})
    if (instance !== null) {
      try {
        await removeInstance(instance)
      } catch (error) {
        throw friendly(error)
      }
    }
    await ctx.runMutation(internal.whatsappConnect.clear, {})
    return null
  },
})
