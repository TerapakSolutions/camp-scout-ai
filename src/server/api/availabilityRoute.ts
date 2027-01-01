/**
 * Live availability for one campground-month, for the campground page.
 *
 *   GET /api/availability?platform=recgov&facilityId=232447&month=2026-12
 *
 * Signed-in users only: this route makes our server call a booking platform, so it must not be
 * an open relay. It reads through the same adapters the watcher uses.
 *
 * Polite by construction. This server's address is the one the watcher polls from, so getting it
 * refused by the booking site would blind every watch:
 *  - an answer is kept per (platform, facility, month) for CACHE_TTL_MS and shared by every user;
 *  - concurrent requests for the same key share one in-flight call;
 *  - ONE budget, UPSTREAM_CALLS_PER_MINUTE, covers every call this route makes, whoever asks;
 *  - after the booking site refuses us, the route makes no call at all for
 *    UPSTREAM_BLOCKED_PAUSE_MS. That pause is SHARED with the watcher (providerRefusal.ts): a
 *    refusal seen by either stops both;
 *  - each user may cause USER_REQUESTS_PER_MINUTE uncached reads per minute. Cached answers are free.
 *
 * Small in memory: the cache holds the SUMMARY (at most DEFAULT_MAX_SITES sites), never the booking
 * site's whole answer, holds at most MAX_CACHE_ENTRIES of them, and drops expired ones on each miss.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { requireUser } from '../auth/authRoutes.js'
import {
  buildCampgroundLink,
  buildSiteDeepLink,
  fetchMonthAvailability as fetchRecGovMonth,
} from '../availability/recGovAdapter.js'
import { summarizeAvailability, type AvailabilitySummary } from '../availability/availabilitySummary.js'
import { PROVIDER_PAUSE_MS, isProviderPaused, noteProviderResult } from '../availability/providerRefusal.js'
import type { FetchAvailabilityResult } from '../availability/types.js'

export interface AvailabilityRouteDeps {
  fetchImpl?: typeof fetch
  /** Clock, for tests. */
  now?: () => number
}

export const AVAILABILITY_PATH = '/api/availability'
export const CACHE_TTL_MS = 5 * 60_000
/** A failed upstream call is remembered briefly, so a platform outage is not hammered. */
export const FAILURE_TTL_MS = 30_000
export const MAX_CACHE_ENTRIES = 100
export const MAX_MONTHS_AHEAD = 12
/** Uncached reads one user may cause per minute. */
export const USER_REQUESTS_PER_MINUTE = 10
/** Calls this route may make to the booking site per minute, across all users. */
export const UPSTREAM_CALLS_PER_MINUTE = 20
/** How long the route (and the watcher) stops calling after the booking site refuses us. */
export const UPSTREAM_BLOCKED_PAUSE_MS = PROVIDER_PAUSE_MS
const MAX_TRACKED_USERS = 5_000
/** The booking platforms count their days in Pacific time; so does "tonight". */
const TIME_ZONE = 'America/Los_Angeles'

/**
 * Recreation.gov only, for now: one request returns a whole month.
 *  - ReserveCalifornia refuses requests from our server.
 *  - The Flybook adapter makes one spaced request per NIGHT, far too slow for a page load.
 * Watches on both are off by default too (see watchRoute.ts).
 */
type LivePlatform = 'recgov'
const NO_LIVE_PAGE_PLATFORMS = new Set(['reservecalifornia', 'flybook'])

export interface AvailabilityResponse extends AvailabilitySummary {
  platform: LivePlatform
  facilityId: string
  month: string
  /** When the platform was last read (ISO). Up to CACHE_TTL_MS old. */
  fetchedAt: string
  /** The campground's own page on the booking platform. */
  campgroundUrl: string
}

/** What the cache keeps: the summary, or the fact that the read failed. Never the raw answer. */
type Settled =
  | { ok: true; fetchedAt: number; summary: AvailabilitySummary }
  | { ok: false; status: number | null }

interface CacheEntry {
  expiresAt: number
  /** The Pacific day the summary was cut for. A new day needs a new summary. */
  today: string
  result: Promise<Settled>
  /** Set once settled; used only to report the cache's size. */
  settled?: Settled
}

const cache = new Map<string, CacheEntry>()
const userWindows = new Map<string, { count: number; resetAt: number }>()
let upstreamWindow = { count: 0, resetAt: 0 }

export function __resetAvailabilityRouteForTests(): void {
  cache.clear()
  userWindows.clear()
  upstreamWindow = { count: 0, resetAt: 0 }
}

export function getAvailabilityCacheSize(): number {
  return cache.size
}

/** Approximate size of everything the cache holds, as JSON. */
export function getAvailabilityCacheBytes(): number {
  let bytes = 0
  for (const entry of cache.values()) bytes += JSON.stringify(entry.settled ?? null).length
  return bytes
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/** 'YYYY-MM-DD' in Pacific time. */
function pacificDate(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms))
}

function addMonths(monthKey: string, months: number): string {
  const [year, month] = monthKey.split('-').map(Number)
  const index = year * 12 + (month - 1) + months
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

function overUserLimit(userId: string, now: number): boolean {
  const window = userWindows.get(userId)
  if (!window || now >= window.resetAt) {
    if (userWindows.size >= MAX_TRACKED_USERS) {
      for (const [key, value] of userWindows) if (now >= value.resetAt) userWindows.delete(key)
      if (userWindows.size >= MAX_TRACKED_USERS) userWindows.clear()
    }
    userWindows.set(userId, { count: 1, resetAt: now + 60_000 })
    return false
  }
  if (window.count >= USER_REQUESTS_PER_MINUTE) return true
  window.count += 1
  return false
}

function fetchUpstream(
  _platform: LivePlatform,
  facilityId: string,
  month: string,
  fetchImpl?: typeof fetch,
): Promise<FetchAvailabilityResult> {
  return fetchRecGovMonth(facilityId, month, { fetchImpl })
}

/** True when a call may go out now: the platform is not paused and the shared budget has room. */
function upstreamAvailable(platform: LivePlatform, now: number): boolean {
  if (isProviderPaused(platform, now)) return false
  if (now >= upstreamWindow.resetAt) upstreamWindow = { count: 0, resetAt: now + 60_000 }
  return upstreamWindow.count < UPSTREAM_CALLS_PER_MINUTE
}

function cachedEntry(key: string, today: string, now: number): CacheEntry | null {
  const hit = cache.get(key)
  return hit && now < hit.expiresAt && hit.today === today ? hit : null
}

/** Start one read of the booking site and cache its summary. Spends one call from the budget. */
function startRead(
  key: string,
  platform: LivePlatform,
  facilityId: string,
  month: string,
  today: string,
  now: number,
  clock: () => number,
  deps: AvailabilityRouteDeps,
): CacheEntry {
  // Drop what has expired on every miss, so the cache never sits full of dead entries.
  for (const [k, v] of cache) if (now >= v.expiresAt || v.today !== today) cache.delete(k)
  // Still full: drop the oldest (Map keeps insertion order). Anyone awaiting it keeps its promise.
  while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string)

  upstreamWindow.count += 1
  const entry: CacheEntry = {
    expiresAt: now + CACHE_TTL_MS,
    today,
    result: fetchUpstream(platform, facilityId, month, deps.fetchImpl)
      .catch((): FetchAvailabilityResult => ({ ok: false }))
      .then((upstream): Settled => {
        const settledAt = clock()
        let settled: Settled
        if (upstream.ok && upstream.availability) {
          settled = {
            ok: true,
            fetchedAt: settledAt,
            summary: summarizeAvailability(upstream.availability, { today, bookUrlFor: buildSiteDeepLink }),
          }
          entry.expiresAt = settledAt + CACHE_TTL_MS
        } else {
          settled = { ok: false, status: upstream.status ?? null }
          // Timed from when the failure ARRIVED: a call that took 20 s to fail is still remembered
          // for the full window.
          entry.expiresAt = settledAt + FAILURE_TTL_MS
        }
        // Tell the watcher too: one refusal stops every caller of this booking site.
        noteProviderResult(platform, { ok: settled.ok, status: upstream.status }, 'page', settledAt)
        entry.settled = settled
        return settled
      }),
  }
  cache.set(key, entry)
  return entry
}

export async function handleAvailabilityRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AvailabilityRouteDeps = {},
): Promise<boolean> {
  const [pathname, query = ''] = (req.url ?? '').split('?')
  if (pathname !== AVAILABILITY_PATH) return false

  if ((req.method ?? 'GET') !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed.' })
    return true
  }

  const user = requireUser(req)
  if (!user) {
    sendJson(res, 401, { error: 'Sign in required.' })
    return true
  }

  const clock = deps.now ?? Date.now
  const now = clock()
  const params = new URLSearchParams(query)
  const platform = params.get('platform') ?? 'recgov'
  const facilityId = params.get('facilityId') ?? ''
  const today = pacificDate(now)
  const month = params.get('month') ?? today.slice(0, 7)

  if (NO_LIVE_PAGE_PLATFORMS.has(platform)) {
    sendJson(res, 400, {
      error: 'Live availability is not available for this booking site yet.',
      code: 'platform_unavailable',
    })
    return true
  }
  if (platform !== 'recgov') {
    sendJson(res, 400, { error: 'Unknown platform.', code: 'bad_request' })
    return true
  }
  if (!/^\d{1,12}$/.test(facilityId)) {
    sendJson(res, 400, { error: 'facilityId must be a number.', code: 'bad_request' })
    return true
  }
  const firstMonth = today.slice(0, 7)
  if (
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
    month < firstMonth ||
    month > addMonths(firstMonth, MAX_MONTHS_AHEAD)
  ) {
    sendJson(res, 400, {
      error: `month must be YYYY-MM, from this month to ${MAX_MONTHS_AHEAD} months ahead.`,
      code: 'bad_request',
    })
    return true
  }

  const key = `${platform}:${facilityId}:${month}`
  let entry = cachedEntry(key, today, now)
  if (!entry) {
    // Only an uncached read costs anything, so only that is limited.
    // Checked before the user's own limit: a request we refuse as busy costs the user nothing.
    if (!upstreamAvailable(platform, now)) {
      sendJson(res, 503, {
        error: 'Live availability is busy right now. Please try again in a few minutes.',
        code: 'busy',
      })
      return true
    }
    if (overUserLimit(user.uid, now)) {
      sendJson(res, 429, { error: 'Too many requests. Please try again in a minute.', code: 'rate_limited' })
      return true
    }
    entry = startRead(key, platform, facilityId, month, today, now, clock, deps)
  }

  const settled = await entry.result

  if (settled.ok === false) {
    if (settled.status === 404) {
      sendJson(res, 404, {
        error: 'The booking site has no availability feed for this campground.',
        code: 'not_found',
      })
      return true
    }
    // The platform's own status stays in our logs, not in the response.
    console.error(
      JSON.stringify({
        scope: 'availability',
        msg: 'upstream_failed',
        platform,
        facilityId,
        month,
        status: settled.status,
      }),
    )
    sendJson(res, 502, {
      error: 'The booking site did not answer. Try again in a minute.',
      code: 'upstream_failed',
    })
    return true
  }

  const body: AvailabilityResponse = {
    platform,
    facilityId,
    month,
    fetchedAt: new Date(settled.fetchedAt).toISOString(),
    campgroundUrl: buildCampgroundLink(facilityId),
    ...settled.summary,
  }
  sendJson(res, 200, body)
  return true
}
