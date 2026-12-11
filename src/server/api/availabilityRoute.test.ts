/** @jest-environment node */
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'
import {
  CACHE_TTL_MS,
  FAILURE_TTL_MS,
  MAX_CACHE_ENTRIES,
  USER_REQUESTS_PER_MINUTE,
  __resetAvailabilityRouteForTests,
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
  opts: { user?: string | null; fetchImpl?: typeof fetch; now?: number; method?: string } = {},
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
    now: () => opts.now ?? NOW,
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

    it('limits each user per minute, and not other users', async () => {
      const upstream = fakeFetch()
      for (let i = 0; i < USER_REQUESTS_PER_MINUTE; i += 1) {
        expect((await get(URL_OK, { fetchImpl: upstream.impl })).status).toBe(200)
      }
      expect((await get(URL_OK, { fetchImpl: upstream.impl })).status).toBe(429)
      expect((await get(URL_OK, { fetchImpl: upstream.impl, user: 'user-b' })).status).toBe(200)
      expect((await get(URL_OK, { fetchImpl: upstream.impl, now: NOW + 60_000 })).status).toBe(200)
    })

    it('does not let the cache grow without limit', async () => {
      const upstream = fakeFetch()
      for (let i = 0; i < MAX_CACHE_ENTRIES + 20; i += 1) {
        await get(`/api/availability?facilityId=${1000 + i}&month=2026-12`, {
          fetchImpl: upstream.impl,
          user: `user-${i}`,
        })
      }
      expect(getAvailabilityCacheSize()).toBeLessThanOrEqual(MAX_CACHE_ENTRIES)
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
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(errorSpy.mock.calls[0][0]).toContain('"status":403')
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
