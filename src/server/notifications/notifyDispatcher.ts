/**
 * Notify dispatcher: turn diff-engine matches into actual alerts. Handles dedup
 * (one alert per watch+site+date via the unique alerts_sent.dedupKey), message
 * formatting with the all-important deep link, channel fan-out (SMS, email,
 * Pushover), and recording every send. Never throws into the scheduler loop.
 */
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import type { Db } from '../db/index.js'
import { alertsSent, userSettings, type WatchRow } from '../db/schema.js'
import { buildSiteDeepLink } from '../availability/recGovAdapter.js'
import { buildReserveCaliforniaLink } from '../availability/reserveCaliforniaAdapter.js'
import { buildFlybookBookingLink } from '../availability/flybookAdapter.js'
import type { WatchMatch } from '../availability/diffEngine.js'
import { sendSms, twilioConfigured, type SendSmsDeps } from './twilioSmsSender.js'
import { emailConfigured, sendEmail, type SendEmailDeps } from './emailSender.js'
import { pushoverConfigured, sendPushover, type SendPushoverDeps } from './pushoverSender.js'
import { redactContactInfo } from './redactContact.js'
import { worthRetryingStatus } from './sendTimeout.js'
import { noteSendFailure } from './providerAccountAlert.js'

/** Global kill-switch: set WATCH_SMS_ENABLED=false to stop all SMS sends. */
function smsSendingEnabled(): boolean {
  return process.env.WATCH_SMS_ENABLED !== 'false'
}

export interface DispatchResult {
  sent: number
  skipped: number
  failed: number
  /**
   * How many of the failed sends the provider did NOT clearly refuse: a timeout, a dropped
   * connection, a reply that never arrived. Such a send may have been delivered, so a caller
   * must not treat it as "reached nobody" and send it again.
   */
  unconfirmed: number
  /**
   * How many of the failed sends were refused in a way that sending again could change: the
   * provider was down or busy, or the request never left. 0 with `failed > 0` and
   * `unconfirmed === 0` means every channel refused the request itself, so a retry cannot help.
   */
  worthRetrying: number
  /**
   * One `channel: error` entry per failed send, so a caller can log WHY (e.g. a timeout). The
   * provider's HTTP status and error code are kept; phone numbers and emails are redacted.
   */
  errors: string[]
}

export interface DispatchDeps {
  smsDeps?: SendSmsDeps
  emailDeps?: SendEmailDeps
  pushoverDeps?: SendPushoverDeps
  /** Override deep-link builder (Phase 2 RC uses a different one). */
  deepLinkFor?: (platform: string, siteId: string) => string
  /** The time now, in ms. Used to space out the owner's alert about a rejected account. */
  now?: () => number
}

function deepLinkForMatch(watch: WatchRow, siteId: string, deps: DispatchDeps): string {
  if (deps.deepLinkFor) return deps.deepLinkFor(watch.platform, siteId)
  if (watch.platform === 'reservecalifornia') return buildReserveCaliforniaLink()
  if (watch.platform === 'flybook') return buildFlybookBookingLink(watch.facilityId)
  return buildSiteDeepLink(siteId)
}

/** Channel button label for the booking link, per platform. */
function bookUrlTitle(platform: string): string {
  if (platform === 'reservecalifornia') return 'Book on ReserveCalifornia'
  if (platform === 'flybook') return 'Book now'
  return 'Book on Recreation.gov'
}

export function formatMessage(watch: WatchRow, match: WatchMatch, deepLink: string): string {
  const loop = match.loop ? ` (${match.loop})` : ''
  const nights = match.nights > 1 ? `, ${match.nights} nts` : ''
  return `🏕 SPOT FREED: ${watch.campgroundName} — Site ${match.siteName}${loop} on ${match.date}${nights}. Book now: ${deepLink}`
}

/**
 * ONE message for a batch of freed slots. A campground's first poll can surface
 * hundreds of available site-nights at once; we must never send one alert each
 * (that was the volume-spike bug).
 *
 * The link deep-links to the FIRST freed site's page (recgov), NOT the campground
 * list — one tap lands on a bookable site instead of a scroll of every site. And
 * because recreation.gov has no URL parameter to pre-select a date (verified
 * 2026-07-21: it strips ?date= and ignores ?checkInDate=), we keep the exact date
 * in the text and list the freed site numbers so they can be pasted into
 * recreation.gov's "Search Site Number or Loop" box.
 */
export function formatBatchMessage(
  watch: WatchRow,
  matches: WatchMatch[],
  deps: DispatchDeps,
): { body: string; deepLink: string } {
  const first = matches[0]
  const link = deepLinkForMatch(watch, first.siteId, deps)
  if (matches.length === 1) {
    return { body: formatMessage(watch, first, link), deepLink: link }
  }
  const siteNumbers = [...new Set(matches.map((m) => m.siteName))]
  const shown = siteNumbers.slice(0, 6).join(', ')
  const more = siteNumbers.length > 6 ? ` +${siteNumbers.length - 6} more` : ''
  const loop = first.loop ? ` (${first.loop})` : ''
  const body =
    `🏕 ${matches.length} openings at ${watch.campgroundName} for your dates. ` +
    `Sites: ${shown}${more}. ` +
    `Link opens ${first.siteName}${loop} on ${first.date} — Book: ${link}`
  return { body, deepLink: link }
}

function recordFailure(
  result: DispatchResult,
  channel: string,
  failure: { error?: string; status?: number; errorCode?: number | null; refused?: boolean },
): void {
  result.failed += 1
  const error = failure.error ?? 'unknown error'
  if (!failure.refused) result.unconfirmed += 1
  else if (worthRetryingStatus(failure.status)) result.worthRetrying += 1
  const tags = [
    // A sender with no provider message already says `HTTP <status>`; don't repeat it.
    failure.status !== undefined && error !== `HTTP ${failure.status}` ? `HTTP ${failure.status}` : '',
    failure.errorCode != null ? `code ${failure.errorCode}` : '',
  ].filter(Boolean)
  const label = tags.length ? `${channel} (${tags.join(', ')})` : channel
  result.errors.push(`${label}: ${redactContactInfo(error)}`)
}

const UNSHOWABLE_THROWN = '(a thrown value that cannot be shown)'
const NO_THROWN_MESSAGE = '(no message)'
/** The most of a thrown message that is kept, after redaction. A stack is kept to 2000. */
const MAX_THROWN_MESSAGE_CHARS = 500

/**
 * The message and stack of a thrown value, as text. Anything can be thrown, and reading it can
 * throw again: an object with no prototype has no `toString`, and `message`, `name` or `stack`
 * can be a getter that throws or a value that is not text. This never throws, because a throw
 * here would leave the dispatch and fail the watcher's whole tick.
 *
 * A message with nothing in it becomes the error's name, so the log still says what threw.
 */
function describeThrown(reason: unknown): { message: string; stack?: string } {
  let message = UNSHOWABLE_THROWN
  try {
    message = String(reason instanceof Error ? reason.message : reason)
    if (!message.trim()) {
      message = NO_THROWN_MESSAGE
      const name: unknown = reason instanceof Error ? reason.name : undefined
      if (typeof name === 'string' && name.trim()) message = `${name} ${NO_THROWN_MESSAGE}`
    }
  } catch {
    // Keep what was worked out before the throw: the placeholder, or "(no message)".
  }
  let stack: string | undefined
  try {
    const raw: unknown = reason instanceof Error ? reason.stack : undefined
    if (typeof raw === 'string' && raw) stack = raw
  } catch {
    // No stack.
  }
  return { message, stack }
}

/** Redacted first, then shortened: shortening first could cut a number in half and leave it. */
function shownThrownMessage(message: string): string {
  const redacted = redactContactInfo(message)
  return redacted.length > MAX_THROWN_MESSAGE_CHARS ? `${redacted.slice(0, MAX_THROWN_MESSAGE_CHARS - 1)}…` : redacted
}

export async function dispatchMatches(
  db: Db,
  watch: WatchRow,
  matches: WatchMatch[],
  deps: DispatchDeps = {},
): Promise<DispatchResult> {
  const now = deps.now ?? Date.now
  const result: DispatchResult = { sent: 0, skipped: 0, failed: 0, unconfirmed: 0, worthRetrying: 0, errors: [] }
  if (matches.length === 0) return result

  // Notify the watch's OWNER (per-user settings). Phase 2 will additionally gate
  // SMS on phoneVerified + smsConsentAt (once A2P 10DLC is live).
  const owner = db.select().from(userSettings).where(eq(userSettings.userId, watch.userId)).get()
  if (!owner) return result // this user hasn't set up notifications yet

  // Drop slots we've already alerted on (idempotency across polls). A slot whose only record is
  // `failed` (every channel REFUSED the send) reached nobody, so it is not "already alerted": it
  // may be sent again, and its record is then updated in place (dedupKey is unique). A record of
  // `unconfirmed` (the send may have been delivered) blocks like `sent`.
  const fresh: Array<{ match: WatchMatch; dedupKey: string; failedRowId?: string }> = []
  for (const match of matches) {
    const dedupKey = `${watch.id}|${match.siteId}|${match.date}`
    const existing = db
      .select({ id: alertsSent.id, deliveryStatus: alertsSent.deliveryStatus })
      .from(alertsSent)
      .where(eq(alertsSent.dedupKey, dedupKey))
      .get()
    if (existing && existing.deliveryStatus !== 'failed') result.skipped += 1
    else fresh.push({ match, dedupKey, failedRowId: existing?.id })
  }
  if (fresh.length === 0) return result

  const canSms =
    smsSendingEnabled() &&
    owner.smsEnabled &&
    Boolean(owner.phone) &&
    twilioConfigured(deps.smsDeps)
  const canEmail =
    owner.emailEnabled && Boolean(owner.email) && emailConfigured(deps.emailDeps)
  // Pushover is a single-recipient global channel (no per-user pref yet).
  const canPush = pushoverConfigured(deps.pushoverDeps)

  // Exactly ONE message per channel for the whole batch — never one per site-night.
  const { body, deepLink } = formatBatchMessage(watch, fresh.map((f) => f.match), deps)
  const firedChannels: string[] = []

  // The sends do not depend on each other, so they all start now. One slow or dead provider no
  // longer delays the others, and the whole dispatch takes as long as the slowest send, not the
  // sum of them. Every send is awaited before anything is counted or recorded.
  const [smsOutcome, emailOutcome, pushOutcome] = await Promise.allSettled([
    canSms ? sendSms(owner.phone as string, body, deps.smsDeps) : null,
    canEmail
      ? sendEmail(owner.email as string, `🏕 Cancellation alert: ${watch.campgroundName}`, body, deps.emailDeps)
      : null,
    canPush
      ? sendPushover(
          body,
          { title: `🏕 ${watch.campgroundName}`, url: deepLink, urlTitle: bookUrlTitle(watch.platform) },
          deps.pushoverDeps,
        )
      : null,
  ])
  // The senders report failure in their result and do not throw. If one ever does, the throw must
  // not leave this function: the watcher's whole tick would fail, and every watch after this one
  // in that tick would lose its alert (what was read is stored before anything is sent, so a
  // change is found only once).
  //
  // A send that threw may still have reached the provider, so it is counted as a failure that
  // may have been delivered (`refused: false`): it is recorded like any other outcome and is not
  // sent again. A throw is a bug in a sender, not a provider answer, so it is marked `threw:` in
  // the result and logged as its own event with the stack.
  type Thrown = { ok: false; error: string; refused: false; status?: undefined; errorCode?: undefined; errorName?: undefined }
  const settled = <T>(channel: string, outcome: PromiseSettledResult<T>): T | Thrown => {
    if (outcome.status === 'fulfilled') return outcome.value
    const { message, stack: rawStack } = describeThrown(outcome.reason)
    const stack = rawStack ? redactContactInfo(rawStack).slice(0, 2000) : undefined
    const shown = shownThrownMessage(message)
    console.error(
      JSON.stringify({
        scope: 'notify',
        msg: 'notify_sender_threw',
        channel,
        error: shown,
        ...(stack ? { stack } : {}),
      }),
    )
    return { ok: false, error: `threw: ${shown}`, refused: false }
  }

  // Counted in a fixed order (SMS, email, push), whatever order the providers answered in.
  const sms = settled('sms', smsOutcome)
  if (sms) {
    firedChannels.push('sms')
    if (sms.ok) result.sent += 1
    else {
      recordFailure(result, 'sms', sms)
      noteSendFailure('sms', sms.status, now(), sms.errorCode)
    }
  }
  const email = settled('email', emailOutcome)
  if (email) {
    firedChannels.push('email')
    if (email.ok) result.sent += 1
    else {
      recordFailure(result, 'email', email)
      noteSendFailure('email', email.status, now(), email.errorName)
    }
  }
  const push = settled('push', pushOutcome)
  if (push) {
    firedChannels.push('push')
    if (push.ok) result.sent += 1
    else recordFailure(result, 'push', push)
  }
  if (firedChannels.length === 0) result.skipped += fresh.length

  // Record every fresh slot for dedup + history; the message(s) covered them all.
  const channelLabel = firedChannels.length ? firedChannels.join('+') : 'none'
  const deliveryStatus = !firedChannels.length
    ? 'skipped'
    : result.sent > 0
      ? 'sent'
      : result.unconfirmed > 0
        ? 'unconfirmed'
        : 'failed'
  for (const { match, dedupKey, failedRowId } of fresh) {
    if (failedRowId) {
      db.update(alertsSent)
        .set({ channel: channelLabel, messageBody: body, deliveryStatus, sentAt: new Date().toISOString() })
        .where(eq(alertsSent.id, failedRowId))
        .run()
      continue
    }
    db.insert(alertsSent)
      .values({
        id: randomUUID(),
        userId: watch.userId,
        watchId: watch.id,
        dedupKey,
        siteId: match.siteId,
        siteName: match.siteName,
        date: match.date,
        channel: channelLabel,
        deepLink: deepLinkForMatch(watch, match.siteId, deps),
        messageBody: body,
        deliveryStatus,
      })
      .run()
  }

  return result
}
