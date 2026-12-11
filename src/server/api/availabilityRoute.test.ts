/** @jest-environment node */
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'
import {
  __resetProviderRefusalForTests,
  isProviderPaused,
  noteProviderResult,
} from '../availability/providerRefusal.js'
import {
  CACHE_TTL_MS,
  FAILURE_TTL_MS,
  MAX_CACHE_ENTRIES,
  UPSTREAM_BLOCKED_PAUSE_MS,
  UPSTREAM_CALLS_PER_MINUTE,
  USER_REQUESTS_PER_MINUTE,
  __resetAvailabilityRouteForTests,
  getAvailabilityCacheBytes,
  getAvailabilityCacheSize,
  handleAvailabilityRoute,
} from './availabilityRoute.js'

const SECRET = 'test-secret-at-least-16-chars-long'
// 2026-12-11 09:00 Pacific.
const NOW = Date.parse('2026-12-11T17:00:00Z')

// Shape captured from Recreation.gov on 2026-12-11 (Upper Pines 232447, site 044), trimmed.
const upperPines = {
  campsites: {
    '100': {
      campsite_id: '100',
      site: '044',
      loop: 'Upper Pines',
      campsite_reserve_type: 'Site-Specific',
      availabilities: {
        '2026-12-10T00:00:00Z': 'Available',
        '2026-12-11T00:00:00Z': 'Reserved',
        '2026-12-14T00:00:00Z': 'Available',
        '2026-12-15T00:00:00Z': 'Available',
      },
      campsite_type: 'STANDARD NONELECTRIC',
      max_num_people: 6,
    },
  },
  count: 1,
}

function fakeFetch(status = 200, json: unknown = upperPines) {
  const calls: string[] = []
  const impl = (async (url: string) => {
    calls.push(String(url))
    return { ok: status >= 200 && status < 300, status, statusText: 'x', json: async () => json }
  }) as unknown as typeof fetch
  return { impl, calls }
}

async function get(
  url: string,
  opts: { user?: string | null; fetchImpl?: typeof fetch; now?: number; clock?: () => number; method?: string } = {},
) {
  const state = { status: 0, body: '', headers: {} as Record<string, string> }
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      Object.assign(state.headers, headers)
      return res
    },
    end(body?: string) {
      state.body = body ?? ''
    },
  } as unknown as ServerResponse
  const req = Readable.from([]) as unknown as IncomingMessage
  req.method = opts.method ?? 'GET'
  req.url = url
  const user = opts.user === undefined ? 'user-a' : opts.user
  req.headers = user
    ? { cookie: `${SESSION_COOKIE}=${signSession({ uid: user, email: `${user}@example.com` })}` }
    : {}
  const handled = await handleAvailabilityRoute(req, res, {
    fetchImpl: opts.fetchImpl ?? fakeFetch().impl,
    now: opts.clock ?? (() => opts.now ?? NOW),
  })
  return { handled, status: state.status, headers: state.headers, json: state.body ? JSON.parse(state.body) : null }
}

const URL_OK = '/api/availability?platform=recgov&facilityId=232447&month=2026-12'

describe('GET /api/availability', () => {
  let prevSecret: string | undefined
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    prevSecret = process.env.SESSION_SECRET
    process.env.SESSION_SECRET = SECRET
    __resetAvailabilityRouteForTests()
    __resetProviderRefusalForTests()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errorSpy.mockRestore()
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
  })

  it('ignores other paths', async () => {
    expect((await get('/api/watches')).handled).toBe(false)
  })

  it('refuses a signed-out request without calling the booking site', async () => {
    const upstream = fakeFetch()
    const r = await get(URL_OK, { user: null, fetchImpl: upstream.impl })
    expect(r.status).toBe(401)
    expect(upstream.calls).toHaveLength(0)
  })

  it('returns open nights and sites from today on, with booking links', async () => {
    const upstream = fakeFetch()
    const r = await get(URL_OK, { fetchImpl: upstream.impl })
    expect(r.status).toBe(200)
    expect(r.headers['Cache-Control']).toBe('no-store')
    expect(upstream.calls[0]).toContain('/api/camps/availability/campground/232447/month')
    expect(r.json).toMatchObject({
      platform: 'recgov',
      facilityId: '232447',
      month: '2026-12',
      fetchedAt: '2026-12-11T17:00:00.000Z',
      campgroundUrl: 'https://www.recreation.gov/camping/campgrounds/232447/availability',
      totalSites: 1,
      openSiteCount: 1,
      hasDates: true,
      // 12-10 is yesterday in Pacific time, so it is left out.
      nights: [
        { date: '2026-12-14', openSites: 1 },
        { date: '2026-12-15', openSites: 1 },
      ],
    })
    expect(r.json.sites[0]).toMatchObject({
      siteName: '044',
      openDates: ['2026-12-14', '2026-12-15'],
      bookUrl: 'https://www.recreation.gov/camping/campsites/100',
    })
  })

  it('uses Pacific time for "today": late evening Pacific is not yet tomorrow', async () => {
    // 2026-12-10 23:30 Pacific is 2026-12-11 07:30 UTC.
    const r = await get(URL_OK, { now: Date.parse('2026-12-11T07:30:00Z') })
    expect(r.json.nights[0]).toEqual({ date: '2026-12-10', openSites: 1 })
  })

  it('defaults to the current month', async () => {
    const r = await get('/api/availability?facilityId=232447')
    expect(r.json.month).toBe('2026-12')
  })

  it.each([
    ['a non-numeric facility', '/api/availability?facilityId=232447/../x&month=2026-12'],
    ['a missing facility', '/api/availability?month=2026-12'],
    ['an unknown platform', '/api/availability?platform=other&facilityId=1&month=2026-12'],
    ['a past month', '/api/availability?facilityId=232447&month=2026-11'],
    ['a month too far ahead', '/api/availability?facilityId=232447&month=2028-01'],
    ['a malformed month', '/api/availability?facilityId=232447&month=2026-13'],
  ])('rejects %s without calling the booking site', async (_name, url) => {
    const upstream = fakeFetch()
    const r = await get(url, { fetchImpl: upstream.impl })
    expect(r.status).toBe(400)
    expect(upstream.calls).toHaveLength(0)
  })

  it('accepts the last allowed month', async () => {
    expect((await get('/api/availability?facilityId=232447&month=2027-12')).status).toBe(200)
  })

  it.each(['reservecalifornia', 'flybook'])('says %s is not available, without calling anything', async (platform) => {
    const upstream = fakeFetch()
    const r = await get(`/api/availability?platform=${platform}&facilityId=356&month=2026-12`, {
      fetchImpl: upstream.impl,
    })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('platform_unavailable')
    expect(upstream.calls).toHaveLength(0)
  })

  it('refuses anything but GET', async () => {
    expect((await get(URL_OK, { method: 'POST' })).status).toBe(405)
  })

  describe('being polite to the booking site', () => {
    it('calls it once for many users inside the cache window', async () => {
      const upstream = fakeFetch()
      await get(URL_OK, { fetchImpl: upstream.impl, user: 'user-a' })
      await get(URL_OK, { fetchImpl: upstream.impl, user: 'user-b', now: NOW + CACHE_TTL_MS - 1 })
      expect(upstream.calls).toHaveLength(1)
    })

    it('shares one call between concurrent requests', async () => {
      const upstream = fakeFetch()
      await Promise.all([
        get(URL_OK, { fetchImpl: upstream.impl, user: 'user-a' }),
        get(URL_OK, { fetchImpl: upstream.impl, user: 'user-b' }),
      ])
      expect(upstream.calls).toHaveLength(1)
    })

    it('calls it again after the cache window, and reports the new read time', async () => {
      const upstream = fakeFetch()
      await get(URL_OK, { fetchImpl: upstream.impl })
      const r = await get(URL_OK, { fetchImpl: upstream.impl, now: NOW + CACHE_TTL_MS })
      expect(upstream.calls).toHaveLength(2)
      expect(r.json.fetchedAt).toBe(new Date(NOW + CACHE_TTL_MS).toISOString())
    })

    it('keeps a separate entry per month', async () => {
      const upstream = fakeFetch()
      await get(URL_OK, { fetchImpl: upstream.impl })
      await get('/api/availability?facilityId=232447&month=2027-01', { fetchImpl: upstream.impl })
      expect(upstream.calls).toHaveLength(2)
    })

    it('remembers a failure only briefly', async () => {
      const down = fakeFetch(503, {})
      expect((await get(URL_OK, { fetchImpl: down.impl })).status).toBe(502)
      expect((await get(URL_OK, { fetchImpl: down.impl, now: NOW + FAILURE_TTL_MS - 1 })).status).toBe(502)
      expect(down.calls).toHaveLength(1)
      const up = fakeFetch()
      expect((await get(URL_OK, { fetchImpl: up.impl, now: NOW + FAILURE_TTL_MS })).status).toBe(200)
      expect(up.calls).toHaveLength(1)
    })

    const other = (i: number, month = '2026-12') => `/api/availability?facilityId=${1000 + i}&month=${month}`

    it('limits how many campgrounds one user can make it read per minute, and not other users', async () => {
      const upstream = fakeFetch()
      // The per-user allowance is below the shared budget, so only the user limit is in play.
      expect(USER_REQUESTS_PER_MINUTE).toBeLessThan(UPSTREAM_CALLS_PER_MINUTE)
      for (let i = 0; i < USER_REQUESTS_PER_MINUTE; i += 1) {
        expect((await get(other(i), { fetchImpl: upstream.impl })).status).toBe(200)
      }
      const refused = await get(other(999), { fetchImpl: upstream.impl })
      expect(refused.status).toBe(429)
      expect(refused.json.code).toBe('rate_limited')
      expect(upstream.calls).toHaveLength(USER_REQUESTS_PER_MINUTE)
      expect((await get(other(998), { fetchImpl: upstream.impl, user: 'user-b' })).status).toBe(200)
      expect((await get(other(997), { fetchImpl: upstream.impl, now: NOW + 60_000 })).status).toBe(200)
    })

    it('does not count an answer served from the cache against the user', async () => {
      const upstream = fakeFetch()
      for (let i = 0; i < USER_REQUESTS_PER_MINUTE * 3; i += 1) {
        expect((await get(URL_OK, { fetchImpl: upstream.impl })).status).toBe(200)
      }
      expect(upstream.calls).toHaveLength(1)
    })

    it('has ONE budget for calls to the booking site, shared by every user', async () => {
      const upstream = fakeFetch()
      // Many accounts, each well inside its own allowance, each asking for a different campground.
      const statuses: number[] = []
      for (let i = 0; i < UPSTREAM_CALLS_PER_MINUTE + 15; i += 1) {
        statuses.push((await get(other(i), { fetchImpl: upstream.impl, user: `user-${i}` })).status)
      }
      expect(upstream.calls).toHaveLength(UPSTREAM_CALLS_PER_MINUTE)
      expect(statuses.filter((s) => s === 200)).toHaveLength(UPSTREAM_CALLS_PER_MINUTE)
      expect(statuses.filter((s) => s === 503)).toHaveLength(15)
    })

    it('still serves cached campgrounds when the shared budget is spent, and recovers a minute later', async () => {
      const upstream = fakeFetch()
      await get(URL_OK, { fetchImpl: upstream.impl })
      for (let i = 0; i < UPSTREAM_CALLS_PER_MINUTE; i += 1) {
        await get(other(i), { fetchImpl: upstream.impl, user: `user-${i}` })
      }
      const busy = await get(other(500), { fetchImpl: upstream.impl, user: 'late' })
      expect(busy.status).toBe(503)
      expect(busy.json.code).toBe('busy')
      expect((await get(URL_OK, { fetchImpl: upstream.impl, user: 'late' })).status).toBe(200)
      expect((await get(other(500), { fetchImpl: upstream.impl, user: 'late', now: NOW + 60_000 })).status).toBe(200)
    })

    it.each([403, 429])('stops calling the booking site for a while after it answers %s', async (status) => {
      const refusing = fakeFetch(status, {})
      expect((await get(other(1), { fetchImpl: refusing.impl })).status).toBe(502)
      // Different campgrounds, different users: none of these may reach the booking site.
      for (let i = 2; i < 12; i += 1) {
        const r = await get(other(i), { fetchImpl: refusing.impl, user: `user-${i}`, now: NOW + i * 1000 })
        expect(r.status).toBe(503)
      }
      expect(refusing.calls).toHaveLength(1)

      const stillPaused = await get(other(20), { fetchImpl: refusing.impl, now: NOW + UPSTREAM_BLOCKED_PAUSE_MS - 1 })
      expect(stillPaused.status).toBe(503)
      const healthy = fakeFetch()
      expect((await get(other(21), { fetchImpl: healthy.impl, now: NOW + UPSTREAM_BLOCKED_PAUSE_MS })).status).toBe(200)
      expect(healthy.calls).toHaveLength(1)
    })

    it('shares the pause with the watcher: a refusal the watcher saw stops this route too', async () => {
      noteProviderResult('recgov', { ok: false, status: 403 }, 'watcher', NOW, { alert: async () => {} })
      const upstream = fakeFetch()
      const r = await get(other(1), { fetchImpl: upstream.impl })
      expect(r.status).toBe(503)
      expect(upstream.calls).toHaveLength(0)
    })

    it('tells the watcher when this route is refused', async () => {
      await get(other(1), { fetchImpl: fakeFetch(403, {}).impl })
      expect(isProviderPaused('recgov', NOW + 1)).toBe(true)
    })

    it('does not spend a user read on a request refused as busy', async () => {
      const upstream = fakeFetch()
      for (let i = 0; i < UPSTREAM_CALLS_PER_MINUTE; i += 1) {
        await get(other(i), { fetchImpl: upstream.impl, user: `user-${i}` })
      }
      // The shared budget is spent. This user is refused as busy many times...
      // Asked 30 s later, so that a wrongly charged read would still be on the books when the
      // shared budget returns at 60 s.
      for (let i = 0; i < USER_REQUESTS_PER_MINUTE + 5; i += 1) {
        const r = await get(other(100 + i), { fetchImpl: upstream.impl, user: 'patient', now: NOW + 30_000 })
        expect(r.status).toBe(503)
      }
      // ...and still has their whole allowance when the budget returns.
      for (let i = 0; i < USER_REQUESTS_PER_MINUTE; i += 1) {
        const r = await get(other(200 + i), { fetchImpl: upstream.impl, user: 'patient', now: NOW + 60_000 })
        expect(r.status).toBe(200)
      }
    })

    it('does not pause for an ordinary failure such as a 503 or a missing campground', async () => {
      expect((await get(other(1), { fetchImpl: fakeFetch(503, {}).impl })).status).toBe(502)
      expect((await get(other(2), { fetchImpl: fakeFetch(404, {}).impl })).status).toBe(404)
      expect((await get(other(3), { fetchImpl: fakeFetch().impl })).status).toBe(200)
    })

    it('times a failure from when it ARRIVED, not from when the request started', async () => {
      // The booking site takes 20 s to fail. The failure must then be remembered for the full window.
      let clock = NOW
      const slowFailure = (async () => {
        clock += 20_000
        return { ok: false, status: 503, statusText: 'x', json: async () => ({}) }
      }) as unknown as typeof fetch
      expect((await get(URL_OK, { fetchImpl: slowFailure, clock: () => clock })).status).toBe(502)

      const upstream = fakeFetch()
      const justBefore = NOW + 20_000 + FAILURE_TTL_MS - 1
      expect((await get(URL_OK, { fetchImpl: upstream.impl, now: justBefore })).status).toBe(502)
      expect(upstream.calls).toHaveLength(0)
    })

    describe('memory', () => {
      // One real Upper Pines month is 237 sites x ~31 nights. Holding the platform's whole answer
      // measured ~400 KB per entry (Tier 2, 2026-12-11), so the cache must hold the summary only.
      const bigMonth = {
        campsites: Object.fromEntries(
          Array.from({ length: 237 }, (_, s) => [
            String(s),
            {
              campsite_id: String(s),
              site: String(s).padStart(3, '0'),
              loop: 'Upper Pines',
              campsite_type: 'STANDARD NONELECTRIC',
              max_num_people: 6,
              availabilities: Object.fromEntries(
                Array.from({ length: 31 }, (_, d) => [
                  `2026-12-${String(d + 1).padStart(2, '0')}T00:00:00Z`,
                  d % 3 === 0 ? 'Available' : 'Reserved',
                ]),
              ),
            },
          ]),
        ),
      }

      it('keeps a small summary per campground-month, not the booking site answer', async () => {
        const r = await get(URL_OK, { fetchImpl: fakeFetch(200, bigMonth).impl })
        expect(r.json.totalSites).toBe(237)
        const rawBytes = JSON.stringify(bigMonth).length
        expect(getAvailabilityCacheBytes()).toBeLessThan(rawBytes / 5)
      })

      it('never holds more than the entry cap', async () => {
        const upstream = fakeFetch()
        for (let i = 0; i < MAX_CACHE_ENTRIES + 20; i += 1) {
          // One per minute, so neither the user limit nor the shared budget is in play.
          await get(other(i), { fetchImpl: upstream.impl, user: `user-${i}`, now: NOW + i * 60_000 })
        }
        expect(getAvailabilityCacheSize()).toBeLessThanOrEqual(MAX_CACHE_ENTRIES)
        expect(MAX_CACHE_ENTRIES).toBeLessThanOrEqual(100)
      })

      it('drops expired entries as it goes, without waiting to be full', async () => {
        const upstream = fakeFetch()
        for (let i = 0; i < 5; i += 1) await get(other(i), { fetchImpl: upstream.impl, user: `user-${i}` })
        expect(getAvailabilityCacheSize()).toBe(5)
        await get(other(50), { fetchImpl: upstream.impl, now: NOW + CACHE_TTL_MS })
        expect(getAvailabilityCacheSize()).toBe(1)
      })
    })

    it('does not serve yesterday\'s summary after midnight Pacific', async () => {
      // 23:58 Pacific on 12-13, then 00:01 on 12-14: inside the cache window, but a new day.
      const upstream = fakeFetch()
      const before = await get(URL_OK, { fetchImpl: upstream.impl, now: Date.parse('2026-12-14T07:58:00Z') })
      expect(before.json.nights.map((n: { date: string }) => n.date)).toEqual(['2026-12-14', '2026-12-15'])
      await get(URL_OK, { fetchImpl: upstream.impl, now: Date.parse('2026-12-15T07:58:00Z') })
      const after = await get(URL_OK, { fetchImpl: upstream.impl, now: Date.parse('2026-12-15T08:01:00Z') })
      expect(after.json.nights.map((n: { date: string }) => n.date)).toEqual(['2026-12-15'])
    })
  })

  describe('when the booking site fails', () => {
    it('answers 404 when the campground has no availability feed', async () => {
      const r = await get(URL_OK, { fetchImpl: fakeFetch(404, {}).impl })
      expect(r.status).toBe(404)
      expect(r.json.code).toBe('not_found')
    })

    it('answers 502 and keeps the platform detail out of the response', async () => {
      const r = await get(URL_OK, { fetchImpl: fakeFetch(403, { error: 'blocked by waf rule 7' }).impl })
      expect(r.status).toBe(502)
      expect(JSON.stringify(r.json)).not.toContain('waf')
      // Two log lines for a refusal: the pause, and the failed read. Neither goes to the browser.
      const logged = errorSpy.mock.calls.map((call) => String(call[0]))
      expect(logged.filter((line) => line.includes('"msg":"upstream_failed"'))).toHaveLength(1)
      expect(logged.filter((line) => line.includes('"msg":"upstream_refused_pausing"'))).toHaveLength(1)
      expect(logged.every((line) => line.includes('"status":403'))).toBe(true)
      expect(logged.join('')).not.toContain('waf')
    })

    it('answers 502 when the call throws', async () => {
      const throwing = (async () => {
        throw new Error('socket hang up')
      }) as unknown as typeof fetch
      const r = await get(URL_OK, { fetchImpl: throwing })
      expect(r.status).toBe(502)
      expect(JSON.stringify(r.json)).not.toContain('socket')
    })
  })
})
