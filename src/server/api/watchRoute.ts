/**
 * Availability-watch API routes — per-user (authenticated via the session
 * cookie; every row is scoped to the signed-in user). Composed into the server
 * in production.mjs. Returns true if it handled the request.
 *
 *   GET    /api/watches            list the user's watches
 *   POST   /api/watches            create a watch (owned by the user)
 *   PATCH  /api/watches/:id        update the user's watch (status/minNights)
 *   DELETE /api/watches/:id        delete the user's watch
 *   GET    /api/alerts             the user's recent alerts
 *   GET    /api/settings/contact   the user's notify prefs
 *   PUT    /api/settings/contact   update the user's notify prefs
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { and, desc, eq } from 'drizzle-orm'

import { getDb } from '../db/index.js'
import { alertsSent, userSettings, watches } from '../db/schema.js'
import {
  checkCampgroundWatchable,
  parseRecGovCampgroundId,
  type WatchableCheck,
} from '../availability/recGovAdapter.js'
import { isProviderPaused, noteProviderResult } from '../availability/providerRefusal.js'
import { checkFacilityWatchable } from '../availability/reserveCaliforniaAdapter.js'
import { checkFacilityWatchable as checkFlybookWatchable } from '../availability/flybookAdapter.js'
import { requireUser } from '../auth/authRoutes.js'
import { readJsonRequestBody } from './jsonBody.js'
import { JsonBodyReadTimeoutError, JsonBodyTooLargeError, isClientGoneBeforeBody } from './requestGuardrails.js'

export interface WatchRouteDeps {
  /** Injectable fetch for the create-time availability probe (tests). */
  fetchImpl?: typeof fetch
  now?: () => number
}

/**
 * Flybook watches are off. Sly Park, the only Flybook campground, moved its bookings to another
 * system. Its Flybook account still answers, with nothing open, so a watch would look healthy and
 * never alert. 'true' reopens this API only: no page offers a Flybook watch.
 *
 * REMOVE WHEN: the park's new system is connected, or we learn that it can't be. Delete the Flybook
 * adapter and its mapping with it.
 * OWNER: Steve. REVIEW BY: 2027-03-31.
 */
const flybookWatchesOn = () => process.env.FLYBOOK_ENABLED === 'true'
const FLYBOOK_OFF_MESSAGE =
  'We can’t watch this campground: its booking system is not connected. Recreation.gov campgrounds work.'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/*
 * Limits on what one account can ask the watcher to do. A watch costs one call to the booking
 * site per month it spans, on every poll, and the watcher works through watches one at a time.
 */
/** Active watches one account may hold. Paused and expired watches do not count. */
export const MAX_ACTIVE_WATCHES_PER_USER = 10
/** Longest watch, in days, counting both the first and the last day. */
export const MAX_WATCH_SPAN_DAYS = 184
/** A watch may not end later than this many months from today. */
export const MAX_WATCH_MONTHS_AHEAD = 12
export const MAX_CAMPGROUND_NAME_LENGTH = 200
export const MAX_FACILITY_ID_LENGTH = 64
export const MAX_MIN_NIGHTS = 30
/**
 * Creating a watch asks the booking site whether the campground can be watched. One account may
 * cause this many of those checks a minute, whether or not a watch is saved.
 */
export const MAX_CREATE_CHECKS_PER_MINUTE = 10
const MAX_TRACKED_USERS = 5_000

const createChecks = new Map<string, { count: number; resetAt: number }>()

export function __resetWatchRouteForTests(): void {
  createChecks.clear()
}

/** Count one create-time check against the user. True when they are over the limit. */
function overCreateCheckLimit(uid: string, now: number): boolean {
  const window = createChecks.get(uid)
  if (!window || now >= window.resetAt) {
    if (createChecks.size >= MAX_TRACKED_USERS) {
      for (const [key, value] of createChecks) if (now >= value.resetAt) createChecks.delete(key)
      if (createChecks.size >= MAX_TRACKED_USERS) createChecks.clear()
    }
    createChecks.set(uid, { count: 1, resetAt: now + 60_000 })
    return false
  }
  window.count += 1
  return window.count > MAX_CREATE_CHECKS_PER_MINUTE
}

/** Milliseconds at UTC midnight for a real YYYY-MM-DD date, or null (2027-02-30 is not real). */
function parseDay(value: string): number | null {
  if (!DATE_RE.test(value)) return null
  const ms = Date.parse(`${value}T00:00:00Z`)
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null
}

/** The last day a watch may end on: the same day of the month, MAX_WATCH_MONTHS_AHEAD on. */
function lastAllowedEndDay(now: number): string {
  const today = new Date(now)
  const limit = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + MAX_WATCH_MONTHS_AHEAD, today.getUTCDate()))
  return limit.toISOString().slice(0, 10)
}

/** undefined = not given; null = given and not acceptable. */
function parseMinNights(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  // Number() alone accepts true, "0x10" and [3]. Only a number, or digits written the ordinary
  // way (no leading zero), is a night count.
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^[1-9]\d{0,2}$/.test(raw))) return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 1 && value <= MAX_MIN_NIGHTS ? value : null
}

const text = (raw: unknown): string => (typeof raw === 'string' ? raw : '')

/**
 * Keep only a valid weekday filter (ints 0–6). An empty or all-7 set means "any
 * day" -> null, which also avoids the footgun where an invalid set would block
 * every match. Other site-filter fields aren't used by the UI yet.
 */
function sanitizeSiteFilters(raw: unknown): { weekdays: number[] } | null {
  if (!raw || typeof raw !== 'object') return null
  const weekdays = (raw as { weekdays?: unknown }).weekdays
  if (!Array.isArray(weekdays)) return null
  const clean = [...new Set(weekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))]
  if (clean.length === 0 || clean.length >= 7) return null
  return { weekdays: clean.sort() }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** The largest watch or settings body that is read. */
const MAX_WATCH_BODY_BYTES = 100_000

/** Reads a JSON object body, within the shared time limit. No body reads as an empty object. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed = await readJsonRequestBody(req, {
    maxBytes: MAX_WATCH_BODY_BYTES,
    // No body is an empty object; a body of `null` is not, and is refused below.
    whenEmpty: {},
    destroyWhenTooLarge: false,
  })
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

export async function handleWatchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WatchRouteDeps = {},
): Promise<boolean> {
  const pathname = req.url?.split('?')[0] ?? ''
  const method = req.method ?? 'GET'

  const isWatchPath =
    pathname === '/api/watches' ||
    pathname.startsWith('/api/watches/') ||
    pathname === '/api/alerts' ||
    pathname === '/api/settings/contact'
  if (!isWatchPath) return false

  // Auth: signed-in user only (session cookie). Everything is scoped to them.
  const user = requireUser(req)
  if (!user) {
    sendJson(res, 401, { error: 'Sign in required.' })
    return true
  }
  const userId = user.uid
  const db = getDb()
  const activeWatchCount = () =>
    db
      .select({ id: watches.id })
      .from(watches)
      .where(and(eq(watches.userId, userId), eq(watches.status, 'active')))
      .all().length
  const tooManyWatches = () =>
    sendJson(res, 400, {
      error: `You can have up to ${MAX_ACTIVE_WATCHES_PER_USER} active watches. Pause or delete one first.`,
      code: 'too_many_watches',
    })

  try {
    // ---- /api/watches ----
    if (pathname === '/api/watches') {
      if (method === 'GET') {
        const rows = db
          .select()
          .from(watches)
          .where(eq(watches.userId, userId))
          .orderBy(desc(watches.createdAt))
          .all()
        sendJson(res, 200, { watches: rows })
        return true
      }
      if (method === 'POST') {
        const body = await readBody(req)
        const platform = text(body.platform) || 'recgov'
        if (
          (body.facilityId != null && typeof body.facilityId !== 'string') ||
          (body.campgroundId != null && typeof body.campgroundId !== 'string')
        ) {
          sendJson(res, 400, { error: 'facilityId must be text.' })
          return true
        }
        let facilityId = text(body.facilityId) || text(body.campgroundId)
        if (!facilityId && typeof body.recgovUrl === 'string' && body.recgovUrl.length <= 2_000) {
          facilityId = parseRecGovCampgroundId(body.recgovUrl) ?? ''
        }
        const campgroundName = text(body.campgroundName)
        const startDate = text(body.startDate)
        const endDate = text(body.endDate)

        if (platform !== 'recgov' && platform !== 'reservecalifornia' && platform !== 'flybook') {
          sendJson(res, 400, {
            error: 'This booking platform is not supported. Recreation.gov campgrounds work.',
          })
          return true
        }
        // ReserveCalifornia's backend (Tyler) 403s our datacenter IP, so watches
        // would silently fail. Gated off unless run from an un-blocked IP.
        if (platform === 'reservecalifornia' && process.env.RESERVECALIFORNIA_ENABLED !== 'true') {
          sendJson(res, 400, {
            error:
              'ReserveCalifornia watching is disabled — their provider blocks our server IP. Recreation.gov campgrounds work.',
          })
          return true
        }
        if (platform === 'flybook' && !flybookWatchesOn()) {
          sendJson(res, 400, { error: FLYBOOK_OFF_MESSAGE })
          return true
        }
        if (!facilityId || !campgroundName || !DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
          sendJson(res, 400, {
            error:
              'Required: facilityId (or recgovUrl), campgroundName, startDate & endDate (YYYY-MM-DD).',
          })
          return true
        }
        if (endDate < startDate) {
          sendJson(res, 400, { error: 'endDate must be on or after startDate.' })
          return true
        }
        // Everything below is checked BEFORE the booking site is called.
        const startMs = parseDay(startDate)
        const endMs = parseDay(endDate)
        if (startMs === null || endMs === null) {
          sendJson(res, 400, { error: 'startDate and endDate must be real dates (YYYY-MM-DD).' })
          return true
        }
        if (endDate > lastAllowedEndDay((deps.now ?? Date.now)())) {
          sendJson(res, 400, {
            error: `A watch can end at most ${MAX_WATCH_MONTHS_AHEAD} months from today.`,
            code: 'too_far_ahead',
          })
          return true
        }
        if ((endMs - startMs) / 86_400_000 + 1 > MAX_WATCH_SPAN_DAYS) {
          sendJson(res, 400, {
            error: `A watch can cover at most ${MAX_WATCH_SPAN_DAYS} days. Split a longer trip into two watches.`,
            code: 'span_too_long',
          })
          return true
        }
        if (campgroundName.length > MAX_CAMPGROUND_NAME_LENGTH || facilityId.length > MAX_FACILITY_ID_LENGTH) {
          sendJson(res, 400, { error: 'campgroundName or facilityId is too long.' })
          return true
        }
        const minNights = parseMinNights(body.minNights)
        if (minNights === null) {
          sendJson(res, 400, { error: `minNights must be a whole number from 1 to ${MAX_MIN_NIGHTS}.` })
          return true
        }
        if (activeWatchCount() >= MAX_ACTIVE_WATCHES_PER_USER) {
          tooManyWatches()
          return true
        }

        // Validate the campground actually has an availability feed before saving
        // — otherwise the watch would error on every poll forever.
        const month = startDate.slice(0, 7)
        const clock = deps.now ?? Date.now
        // The shape of the id is checked here, with no call, so that it holds even while the
        // booking site is paused and the check below is skipped.
        const idLooksValid =
          platform === 'flybook' ? /^[1-9]\d{0,11}$/.test(facilityId) : /^\d{1,12}$/.test(facilityId)
        if (!idLooksValid) {
          sendJson(res, 400, {
            error:
              "This campground doesn't have an availability feed we can watch. Check the ID/link — it may be first-come/permit-only.",
          })
          return true
        }
        if (overCreateCheckLimit(userId, clock())) {
          sendJson(res, 429, {
            error: 'Too many new watches at once. Please try again in a minute.',
            code: 'rate_limited',
          })
          return true
        }
        // The booking site is refusing us (seen by the watcher, the campground page, or an earlier
        // check): make no call. The watch is saved unchecked, as after any failed check, and the
        // watcher reports on it once polling resumes.
        const check: WatchableCheck = isProviderPaused(platform, clock())
          ? { watchable: false, reason: 'probe_error', status: 0 }
          : platform === 'reservecalifornia'
            ? await checkFacilityWatchable(facilityId, month, { fetchImpl: deps.fetchImpl })
            : platform === 'flybook'
              ? await checkFlybookWatchable(facilityId, month, { fetchImpl: deps.fetchImpl })
              : await checkCampgroundWatchable(facilityId, month, { fetchImpl: deps.fetchImpl })
        // Share the outcome with the watcher and the page. Only an answer that carries an HTTP
        // status is reported: status 0 also means "no call was made" (a bad id, a missing key),
        // and that must never count toward a pause.
        if (check.reason === 'ok') {
          noteProviderResult(platform, { ok: true }, 'new-watch check', clock())
        } else if (check.status > 0) {
          noteProviderResult(platform, { ok: false, status: check.status }, 'new-watch check', clock())
        }
        if (check.reason === 'not_found') {
          sendJson(res, 400, {
            error:
              "This campground doesn't have an availability feed we can watch. Check the ID/link — it may be first-come/permit-only.",
          })
          return true
        }
        // A transient probe error (5xx/network) falls through — fail open; the
        // poller will retry rather than block a valid campground on a blip.

        // Counted again here: the check above ran before an await, so requests that arrived
        // together all passed it. Nothing awaits between this count and the insert.
        if (activeWatchCount() >= MAX_ACTIVE_WATCHES_PER_USER) {
          tooManyWatches()
          return true
        }

        const siteFilters = sanitizeSiteFilters(body.siteFilters)

        const id = randomUUID()
        db.insert(watches)
          .values({
            id,
            userId,
            platform,
            facilityId,
            campgroundName,
            startDate,
            endDate,
            minNights: minNights ?? 1,
            siteFilters: siteFilters ? JSON.stringify(siteFilters) : null,
            status: 'active',
          })
          .run()
        const row = db.select().from(watches).where(eq(watches.id, id)).get()
        sendJson(res, 201, { watch: row })
        return true
      }
      res.setHeader('Allow', 'GET, POST')
      sendJson(res, 405, { error: 'Method not allowed.' })
      return true
    }

    // ---- /api/watches/:id (must belong to the user) ----
    if (pathname.startsWith('/api/watches/')) {
      const id = pathname.slice('/api/watches/'.length)
      const existing = db
        .select()
        .from(watches)
        .where(and(eq(watches.id, id), eq(watches.userId, userId)))
        .get()
      if (!existing) {
        sendJson(res, 404, { error: 'Watch not found.' })
        return true
      }
      if (method === 'DELETE') {
        db.delete(watches).where(eq(watches.id, id)).run()
        sendJson(res, 200, { ok: true })
        return true
      }
      if (method === 'PATCH') {
        const body = await readBody(req)
        // Read the watch AGAIN: the body can arrive long after the request opened, and the watch
        // may have been paused, resumed or deleted meanwhile. Nothing awaits from here to the
        // update, so the limit is decided on what is true now.
        const current = db
          .select()
          .from(watches)
          .where(and(eq(watches.id, id), eq(watches.userId, userId)))
          .get()
        if (!current) {
          sendJson(res, 404, { error: 'Watch not found.' })
          return true
        }
        const patch: Record<string, unknown> = {}
        if (typeof body.status === 'string' && ['active', 'paused'].includes(body.status)) {
          patch.status = body.status
        }
        // Resuming is refused the same as creating. Pausing and deleting still work.
        if (patch.status === 'active' && current.platform === 'flybook' && !flybookWatchesOn()) {
          sendJson(res, 400, { error: FLYBOOK_OFF_MESSAGE })
          return true
        }
        const minNights = parseMinNights(body.minNights)
        if (minNights === null) {
          sendJson(res, 400, { error: `minNights must be a whole number from 1 to ${MAX_MIN_NIGHTS}.` })
          return true
        }
        if (minNights !== undefined) patch.minNights = minNights
        // Resuming a watch counts against the limit, the same as creating one.
        if (
          patch.status === 'active' &&
          current.status !== 'active' &&
          activeWatchCount() >= MAX_ACTIVE_WATCHES_PER_USER
        ) {
          tooManyWatches()
          return true
        }
        if (Object.keys(patch).length === 0) {
          sendJson(res, 400, { error: 'Nothing to update (status: active|paused, minNights).' })
          return true
        }
        db.update(watches).set(patch).where(and(eq(watches.id, id), eq(watches.userId, userId))).run()
        const row = db.select().from(watches).where(eq(watches.id, id)).get()
        sendJson(res, 200, { watch: row })
        return true
      }
      res.setHeader('Allow', 'PATCH, DELETE')
      sendJson(res, 405, { error: 'Method not allowed.' })
      return true
    }

    // ---- /api/alerts ----
    if (pathname === '/api/alerts') {
      if (method === 'DELETE') {
        db.delete(alertsSent).where(eq(alertsSent.userId, userId)).run()
        sendJson(res, 200, { ok: true })
        return true
      }
      if (method === 'GET') {
        const rows = db
          .select()
          .from(alertsSent)
          .where(eq(alertsSent.userId, userId))
          .orderBy(desc(alertsSent.sentAt))
          .limit(50)
          .all()
        sendJson(res, 200, { alerts: rows })
        return true
      }
      res.setHeader('Allow', 'GET, DELETE')
      sendJson(res, 405, { error: 'Method not allowed.' })
      return true
    }

    // ---- /api/settings/contact ----
    if (pathname === '/api/settings/contact') {
      if (method === 'GET') {
        const row = db.select().from(userSettings).where(eq(userSettings.userId, userId)).get()
        sendJson(res, 200, { settings: row ?? null })
        return true
      }
      if (method === 'PUT') {
        const body = await readBody(req)
        const values = {
          userId,
          phone: typeof body.phone === 'string' ? body.phone : null,
          email: typeof body.email === 'string' ? body.email : null,
          smsEnabled: body.smsEnabled !== false,
          emailEnabled: body.emailEnabled === true,
          updatedAt: new Date().toISOString(),
        }
        db.insert(userSettings)
          .values(values)
          .onConflictDoUpdate({ target: userSettings.userId, set: values })
          .run()
        const row = db.select().from(userSettings).where(eq(userSettings.userId, userId)).get()
        sendJson(res, 200, { settings: row })
        return true
      }
      res.setHeader('Allow', 'GET, PUT')
      sendJson(res, 405, { error: 'Method not allowed.' })
      return true
    }

    return false
  } catch (err) {
    if (err instanceof SyntaxError) {
      sendJson(res, 400, { error: 'Invalid JSON body.' })
      return true
    }
    if (err instanceof JsonBodyReadTimeoutError || err instanceof JsonBodyTooLargeError) {
      // The rest of the body may still be on its way, so the connection is not reused.
      res.setHeader('Connection', 'close')
      sendJson(res, err instanceof JsonBodyTooLargeError ? 413 : 408, { error: err.message })
      return true
    }
    if (isClientGoneBeforeBody(err)) {
      // The client hung up before its body arrived. Nobody is left to answer, and it is not a
      // server error.
      res.destroy()
      return true
    }
    sendJson(res, 500, { error: 'Watch route error.' })
    return true
  }
}
