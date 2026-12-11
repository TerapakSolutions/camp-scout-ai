/**
 * Live availability for one campground-month, for the campground page.
 *
 *   GET /api/availability?platform=recgov&facilityId=232447&month=2026-12
 *
 * Signed-in users only: this route makes our server call a booking platform, so it must not be
 * an open relay. It reads through the same adapters the watcher uses.
 *
 * Polite by construction:
 *  - one upstream call per (platform, facility, month) per CACHE_TTL_MS, shared by every user;
 *  - concurrent requests for the same key share one in-flight call;
 *  - each user gets a per-minute request allowance.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { requireUser } from '../auth/authRoutes.js'
import {
  buildCampgroundLink,
  buildSiteDeepLink,
  fetchMonthAvailability as fetchRecGovMonth,
} from '../availability/recGovAdapter.js'
import { summarizeAvailability, type AvailabilitySummary } from '../availability/availabilitySummary.js'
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
export const MAX_CACHE_ENTRIES = 500
export const MAX_MONTHS_AHEAD = 12
export const USER_REQUESTS_PER_MINUTE = 30
/** The booking platforms count their days in Pacific time; so does "tonight". */
const TIME_ZONE = 'America/Los_Angeles'

/**
 * Recreation.gov only, for now: one request returns a whole month.
 *  - ReserveCalifornia refuses requests from our server.
 *  - The Flybook adapter makes one spaced request per NIGHT, far too slow for a page load.
 * Both stay watchable where the watcher supports them.
 */
type LivePlatform = 'recgov'
const WATCH_ONLY_PLATFORMS = new Set(['reservecalifornia', 'flybook'])

export interface AvailabilityResponse extends AvailabilitySummary {
  platform: LivePlatform
  facilityId: string
  month: string
  /** When the platform was last read (ISO). Up to CACHE_TTL_MS old. */
  fetchedAt: string
  /** The campground's own page on the booking platform. */
  campgroundUrl: string
}

interface CacheEntry {
  expiresAt: number
  result: Promise<{ fetchedAt: number; upstream: FetchAvailabilityResult }>
}

const cache = new Map<string, CacheEntry>()
const userWindows = new Map<string, { count: number; resetAt: number }>()

export function __resetAvailabilityRouteForTests(): void {
  cache.clear()
  userWindows.clear()
}

export function getAvailabilityCacheSize(): number {
  return cache.size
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
    if (userWindows.size >= MAX_CACHE_ENTRIES) {
      for (const [key, value] of userWindows) if (now >= value.resetAt) userWindows.delete(key)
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

function readThroughCache(
  platform: LivePlatform,
  facilityId: string,
  month: string,
  now: number,
  deps: AvailabilityRouteDeps,
): CacheEntry['result'] {
  const key = `${platform}:${facilityId}:${month}`
  const hit = cache.get(key)
  if (hit && now < hit.expiresAt) return hit.result

  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of cache) if (now >= v.expiresAt) cache.delete(k)
    // Still full: drop the oldest entry (Map keeps insertion order).
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string)
  }

  const entry: CacheEntry = {
    expiresAt: now + CACHE_TTL_MS,
    result: fetchUpstream(platform, facilityId, month, deps.fetchImpl)
      .catch((err: unknown): FetchAvailabilityResult => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      .then((upstream) => {
        if (!upstream.ok) entry.expiresAt = now + FAILURE_TTL_MS
        return { fetchedAt: now, upstream }
      }),
  }
  cache.delete(key)
  cache.set(key, entry)
  return entry.result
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

  const now = (deps.now ?? Date.now)()
  const params = new URLSearchParams(query)
  const platform = params.get('platform') ?? 'recgov'
  const facilityId = params.get('facilityId') ?? ''
  const today = pacificDate(now)
  const month = params.get('month') ?? today.slice(0, 7)

  if (WATCH_ONLY_PLATFORMS.has(platform)) {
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

  if (overUserLimit(user.uid, now)) {
    sendJson(res, 429, { error: 'Too many requests. Please try again in a minute.', code: 'rate_limited' })
    return true
  }

  const { fetchedAt, upstream } = await readThroughCache(platform, facilityId, month, now, deps)

  if (!upstream.ok || !upstream.availability) {
    if (upstream.status === 404) {
      sendJson(res, 404, {
        error: 'The booking site has no availability feed for this campground.',
        code: 'not_found',
      })
      return true
    }
    // The platform's own status and message stay in our logs, not in the response.
    console.error(
      JSON.stringify({
        scope: 'availability',
        msg: 'upstream_failed',
        platform,
        facilityId,
        month,
        status: upstream.status ?? null,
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
    fetchedAt: new Date(fetchedAt).toISOString(),
    campgroundUrl: buildCampgroundLink(facilityId),
    ...summarizeAvailability(upstream.availability, {
      today,
      bookUrlFor: buildSiteDeepLink,
    }),
  }
  sendJson(res, 200, body)
  return true
}
