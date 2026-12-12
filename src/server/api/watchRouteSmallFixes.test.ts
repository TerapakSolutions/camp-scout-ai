/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, watches } from '../db/schema.js'
import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'
import { __resetWatchRouteForTests, handleWatchRoutes } from './watchRoute.js'
import { __resetProviderRefusalForTests, setProviderRefusalAlert } from '../availability/providerRefusal.js'

describe('creating a watch: small fixes', () => {
  const NOW = Date.parse('2026-12-11T18:00:00Z')
  const USER = randomUUID()
  let dir: string
  let prevPath: string | undefined
  let prevSecret: string | undefined
  let upstreamStatus: number
  let alerts: string[]
  let errorLog: jest.SpyInstance

  const upstream = (async () => ({
    ok: upstreamStatus === 200,
    status: upstreamStatus,
    statusText: 'x',
    json: async () => ({ campsites: {} }),
  })) as unknown as typeof fetch

  async function create(over: Record<string, unknown> = {}) {
    const body = { platform: 'recgov', facilityId: '232447', campgroundName: 'Upper Pines', startDate: '2027-06-01', endDate: '2027-06-30', ...over }
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
    req.method = 'POST'
    req.url = '/api/watches'
    req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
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
    await handleWatchRoutes(req, res, { fetchImpl: upstream, now: () => NOW })
    return { status: state.status, json: state.body ? JSON.parse(state.body) : null }
  }
  const saved = () => getDb().select().from(watches).all()

  async function edit(id: string, patch: Record<string, unknown>) {
    const req = Readable.from([Buffer.from(JSON.stringify(patch))]) as unknown as IncomingMessage
    req.method = 'PATCH'
    req.url = `/api/watches/${id}`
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
    await handleWatchRoutes(req, res, { fetchImpl: upstream, now: () => NOW })
    return state.status
  }

  beforeEach(() => {
    upstreamStatus = 200
    alerts = []
    __resetWatchRouteForTests()
    __resetProviderRefusalForTests()
    setProviderRefusalAlert((message) => {
      alerts.push(message)
    })
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'campscout-small-'))
    prevPath = process.env.DATABASE_PATH
    prevSecret = process.env.SESSION_SECRET
    process.env.DATABASE_PATH = join(dir, 'small.sqlite')
    process.env.SESSION_SECRET = 'test-secret-at-least-16-chars-long'
    __resetDbForTests(null)
    getDb().insert(users).values({ id: USER, googleSub: 'sub-a', email: 'a@example.com', name: 'A' }).run()
  })

  afterEach(() => {
    errorLog.mockRestore()
    setProviderRefusalAlert(null)
    __resetProviderRefusalForTests()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
    rmSync(dir, { recursive: true, force: true })
  })

  // The owner's alert said a refusal was "seen by the page" when it was seen by the check that
  // runs when a watch is created. That sends the owner looking in the wrong place.
  describe('a refusal seen by the check that runs when a watch is created', () => {
    it('names that check in the alert to the owner and in the log', async () => {
      upstreamStatus = 403
      await create()
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toMatch(/seen by the new-watch check\./)
      expect(alerts[0]).not.toMatch(/seen by the page/)
      const logged = errorLog.mock.calls.map((c) => JSON.parse(String(c[0]))).find((l) => l.msg === 'upstream_refused_pausing')
      expect(logged).toMatchObject({ platform: 'recgov', status: 403, seenBy: 'new-watch check' })
    })
  })

  // "007" is not how anyone writes seven nights; the server took it as 7.
  describe('minimum nights written with leading zeros', () => {
    it.each(['007', '00', '0', '03'])('rejects "%s"', async (value) => {
      const r = await create({ minNights: value })
      expect(r.status).toBe(400)
      expect(saved()).toHaveLength(0)
    })

    it.each([
      ['7', 7],
      ['30', 30],
      [12, 12],
    ])('still accepts %p', async (value, expected) => {
      const r = await create({ minNights: value })
      expect(r.status).toBe(201)
      expect(r.json.watch.minNights).toBe(expected)
    })

    it('rejects a leading zero when a watch is edited too, and leaves the watch as it was', async () => {
      const created = await create({ minNights: 2 })
      expect(await edit(created.json.watch.id, { minNights: '007' })).toBe(400)
      expect(saved()[0].minNights).toBe(2)
      expect(await edit(created.json.watch.id, { minNights: '7' })).toBe(200)
      expect(saved()[0].minNights).toBe(7)
    })
  })
})
