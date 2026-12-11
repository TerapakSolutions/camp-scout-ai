/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, watches } from '../db/schema.js'
import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'
import {
  MAX_ACTIVE_WATCHES_PER_USER,
  MAX_CAMPGROUND_NAME_LENGTH,
  MAX_MIN_NIGHTS,
  MAX_WATCH_MONTHS_AHEAD,
  MAX_WATCH_SPAN_DAYS,
  __resetWatchRouteForTests,
  handleWatchRoutes,
} from './watchRoute.js'

// One watch costs the watcher one call per month it spans, every poll, and the watcher works
// through watches one at a time. So what a single account can ask for must be bounded.
describe('limits on creating a watch', () => {
  const NOW = Date.parse('2026-12-11T18:00:00Z')
  const USER = randomUUID()
  const OTHER = randomUUID()
  let dir: string
  let prevPath: string | undefined
  let prevSecret: string | undefined
  let probes: number

  const probe = (async () => {
    probes += 1
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ campsites: {} }) }
  }) as unknown as typeof fetch

  async function call(method: string, url: string, body?: unknown, uid = USER) {
    const payload = body != null ? [Buffer.from(JSON.stringify(body))] : []
    const req = Readable.from(payload) as unknown as IncomingMessage
    req.method = method
    req.url = url
    req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid, email: 'camper@example.com' })}` }
    const state = { status: 0, body: '' }
    const res = {
      writeHead(status: number) {
        state.status = status
        return res
      },
      setHeader() {},
      end(text?: string) {
        state.body = text ?? ''
      },
    } as unknown as ServerResponse
    await handleWatchRoutes(req, res, { fetchImpl: probe, now: () => NOW })
    return { status: state.status, json: state.body ? JSON.parse(state.body) : null }
  }

  const watch = (over: Record<string, unknown> = {}) => ({
    platform: 'recgov',
    facilityId: '232447',
    campgroundName: 'Upper Pines',
    startDate: '2027-06-01',
    endDate: '2027-06-30',
    ...over,
  })
  const create = (over: Record<string, unknown> = {}, uid = USER) => call('POST', '/api/watches', watch(over), uid)
  const saved = () => getDb().select().from(watches).all()

  beforeEach(() => {
    probes = 0
    // This file's clock is fixed, so the per-minute allowance for create checks never refills.
    __resetWatchRouteForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-limits-'))
    prevPath = process.env.DATABASE_PATH
    prevSecret = process.env.SESSION_SECRET
    process.env.DATABASE_PATH = join(dir, 'limits.sqlite')
    process.env.SESSION_SECRET = 'test-secret-at-least-16-chars-long'
    __resetDbForTests(null)
    getDb()
      .insert(users)
      .values([
        { id: USER, googleSub: 'sub-a', email: 'a@example.com', name: 'A' },
        { id: OTHER, googleSub: 'sub-b', email: 'b@example.com', name: 'B' },
      ])
      .run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
    rmSync(dir, { recursive: true, force: true })
  })

  it('accepts an ordinary watch', async () => {
    expect((await create()).status).toBe(201)
    expect(saved()).toHaveLength(1)
  })

  describe('dates', () => {
    it('rejects an end date further ahead than the booking window, before calling the booking site', async () => {
      const r = await create({ startDate: '2027-06-01', endDate: '9999-12-31' })
      expect(r.status).toBe(400)
      expect(r.json.error).toMatch(new RegExp(`${MAX_WATCH_MONTHS_AHEAD} months`))
      expect(saved()).toHaveLength(0)
      expect(probes).toBe(0)
    })

    it('accepts an end date on the last allowed day and rejects the day after', async () => {
      expect((await create({ startDate: '2027-12-01', endDate: '2027-12-11' })).status).toBe(201)
      expect((await create({ startDate: '2027-12-01', endDate: '2027-12-12' })).status).toBe(400)
    })

    it('rejects a watch that spans too many days', async () => {
      const r = await create({ startDate: '2027-01-01', endDate: '2027-12-01' })
      expect(r.status).toBe(400)
      expect(r.json.error).toMatch(new RegExp(`${MAX_WATCH_SPAN_DAYS} days`))
      expect(probes).toBe(0)
    })

    it('accepts the longest allowed span and rejects one day more', async () => {
      const day = (offset: number) => new Date(Date.parse('2027-01-01T00:00:00Z') + offset * 86_400_000).toISOString().slice(0, 10)
      expect((await create({ startDate: day(0), endDate: day(MAX_WATCH_SPAN_DAYS - 1) })).status).toBe(201)
      expect((await create({ startDate: day(0), endDate: day(MAX_WATCH_SPAN_DAYS) })).status).toBe(400)
    })

    it('rejects a very old start date, which would also span too far', async () => {
      expect((await create({ startDate: '0001-01-01', endDate: '2027-06-30' })).status).toBe(400)
      expect(probes).toBe(0)
    })

    it.each(['2027-13-01', '2027-02-30', '2027-00-10'])('rejects %s, which is not a real date', async (bad) => {
      expect((await create({ startDate: bad, endDate: '2027-06-30' })).status).toBe(400)
      expect((await create({ startDate: '2027-01-15', endDate: bad })).status).toBe(400)
      expect(probes).toBe(0)
    })
  })

  describe('how many', () => {
    const fill = (uid: string, count: number, status = 'active') =>
      getDb()
        .insert(watches)
        .values(
          Array.from({ length: count }, (_, i) => ({
            id: randomUUID(),
            userId: uid,
            platform: 'recgov',
            facilityId: String(1000 + i),
            campgroundName: `C${i}`,
            startDate: '2027-06-01',
            endDate: '2027-06-30',
            minNights: 1,
            status,
          })),
        )
        .run()

    it('lets one account hold only so many active watches', async () => {
      fill(USER, MAX_ACTIVE_WATCHES_PER_USER)
      const r = await create()
      expect(r.status).toBe(400)
      expect(r.json.error).toMatch(new RegExp(`${MAX_ACTIVE_WATCHES_PER_USER} active watches`))
      expect(probes).toBe(0)
      // Another account is not affected.
      expect((await create({}, OTHER)).status).toBe(201)
    })

    it('holds the limit when many requests arrive at once', async () => {
      // Start with some watches already held, so that the per-minute allowance for create checks
      // (which lets ten requests through) cannot be what holds the limit here.
      const held = MAX_ACTIVE_WATCHES_PER_USER - 4
      fill(USER, held)
      // Every request that is let through passes the first count, then waits on the
      // booking-site check together.
      const results = await Promise.all(
        Array.from({ length: MAX_ACTIVE_WATCHES_PER_USER + 15 }, (_, i) => create({ facilityId: String(5000 + i) })),
      )
      expect(results.filter((r) => r.status === 201)).toHaveLength(4)
      expect(saved()).toHaveLength(MAX_ACTIVE_WATCHES_PER_USER)
    })

    it('does not count paused or expired watches', async () => {
      fill(USER, MAX_ACTIVE_WATCHES_PER_USER - 1)
      fill(USER, 5, 'paused')
      fill(USER, 5, 'expired')
      expect((await create()).status).toBe(201)
    })

    it('does not let a paused watch be resumed past the limit', async () => {
      fill(USER, MAX_ACTIVE_WATCHES_PER_USER)
      fill(USER, 1, 'paused')
      const paused = saved().find((w) => w.status === 'paused')!
      const r = await call('PATCH', `/api/watches/${paused.id}`, { status: 'active' })
      expect(r.status).toBe(400)
      expect(saved().find((w) => w.id === paused.id)!.status).toBe('paused')
    })

    it('decides from the watch as it is when the request body ARRIVES, not when the request opened', async () => {
      fill(USER, MAX_ACTIVE_WATCHES_PER_USER)
      const held = saved()[0]
      // Open a resume request for an ACTIVE watch, but hold its body back.
      const body = new PassThrough()
      const req = body as unknown as IncomingMessage
      req.method = 'PATCH'
      req.url = `/api/watches/${held.id}`
      req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
      const state = { status: 0 }
      const res = {
        writeHead(status: number) {
          state.status = status
          return res
        },
        setHeader() {},
        end() {},
      } as unknown as ServerResponse
      const pending = handleWatchRoutes(req, res, { fetchImpl: probe, now: () => NOW })
      await new Promise((resolve) => setImmediate(resolve))

      // Meanwhile the watch is paused and its place is taken by a new one.
      expect((await call('PATCH', `/api/watches/${held.id}`, { status: 'paused' })).status).toBe(200)
      expect((await create({ facilityId: '7777' })).status).toBe(201)

      // Now the held body arrives. The account is full, so the resume must be refused.
      body.end(JSON.stringify({ status: 'active' }))
      await pending
      expect(state.status).toBe(400)
      expect(saved().filter((w) => w.status === 'active')).toHaveLength(MAX_ACTIVE_WATCHES_PER_USER)
    })

    it('answers 404, not a write, when the watch was deleted while the body was held', async () => {
      fill(USER, 1)
      const held = saved()[0]
      const body = new PassThrough()
      const req = body as unknown as IncomingMessage
      req.method = 'PATCH'
      req.url = `/api/watches/${held.id}`
      req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
      const state = { status: 0 }
      const res = {
        writeHead(status: number) {
          state.status = status
          return res
        },
        setHeader() {},
        end() {},
      } as unknown as ServerResponse
      const pending = handleWatchRoutes(req, res, { fetchImpl: probe, now: () => NOW })
      await new Promise((resolve) => setImmediate(resolve))
      expect((await call('DELETE', `/api/watches/${held.id}`)).status).toBe(200)
      body.end(JSON.stringify({ status: 'paused' }))
      await pending
      expect(state.status).toBe(404)
    })

    it('answers 400 for a JSON body that is not an object', async () => {
      fill(USER, 1)
      expect((await call('PATCH', `/api/watches/${saved()[0].id}`, null as unknown as object)).status).toBe(400)
      const req = Readable.from([Buffer.from('null')]) as unknown as IncomingMessage
      req.method = 'POST'
      req.url = '/api/watches'
      req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
      const state = { status: 0 }
      const res = {
        writeHead(status: number) {
          state.status = status
          return res
        },
        setHeader() {},
        end() {},
      } as unknown as ServerResponse
      await handleWatchRoutes(req, res, { fetchImpl: probe, now: () => NOW })
      expect(state.status).toBe(400)
    })

    it('still lets an active watch be paused or changed at the limit', async () => {
      fill(USER, MAX_ACTIVE_WATCHES_PER_USER)
      const one = saved()[0]
      expect((await call('PATCH', `/api/watches/${one.id}`, { minNights: 2 })).status).toBe(200)
      expect((await call('PATCH', `/api/watches/${one.id}`, { status: 'active' })).status).toBe(200)
      expect((await call('PATCH', `/api/watches/${one.id}`, { status: 'paused' })).status).toBe(200)
    })
  })

  describe('field sizes', () => {
    it('rejects an over-long campground name', async () => {
      expect((await create({ campgroundName: 'x'.repeat(MAX_CAMPGROUND_NAME_LENGTH) })).status).toBe(201)
      expect((await create({ campgroundName: 'x'.repeat(MAX_CAMPGROUND_NAME_LENGTH + 1) })).status).toBe(400)
    })

    it('rejects an over-long or non-text facility id', async () => {
      expect((await create({ facilityId: '9'.repeat(65) })).status).toBe(400)
      expect((await create({ facilityId: { $ne: 1 } })).status).toBe(400)
      expect(probes).toBe(0)
    })

    it('keeps minimum nights a small whole number', async () => {
      expect((await create({ minNights: MAX_MIN_NIGHTS + 1 })).status).toBe(400)
      expect((await create({ minNights: 2.5 })).status).toBe(400)
      const ok = await create({ minNights: 3 })
      expect(ok.status).toBe(201)
      expect(ok.json.watch.minNights).toBe(3)
      const patched = await call('PATCH', `/api/watches/${ok.json.watch.id}`, { minNights: MAX_MIN_NIGHTS + 1 })
      expect(patched.status).toBe(400)
    })
  })
})
