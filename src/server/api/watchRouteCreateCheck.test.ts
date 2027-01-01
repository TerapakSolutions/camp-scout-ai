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
import {
  SILENT_FAILURES_BEFORE_PAUSE,
  __resetProviderRefusalForTests,
  isProviderPaused,
  noteProviderResult,
} from '../availability/providerRefusal.js'
import { MAX_CREATE_CHECKS_PER_MINUTE, __resetWatchRouteForTests, handleWatchRoutes } from './watchRoute.js'

// Creating a watch asks the booking site whether the campground can be watched. That is a third
// caller of the booking site, next to the watcher and the campground page, from the same address.
describe('the check of the booking site when a watch is created', () => {
  const NOW = Date.parse('2026-12-11T18:00:00Z')
  const USER = randomUUID()
  const OTHER = randomUUID()
  let dir: string
  let prevPath: string | undefined
  let prevSecret: string | undefined
  let prevFlybookKey: string | undefined
  let prevFlybookEnabled: string | undefined
  let errorSpy: jest.SpyInstance

  function upstream(status = 200) {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      return { ok: status === 200, status, statusText: 'x', json: async () => ({ campsites: {} }) }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  async function create(fetchImpl: typeof fetch, over: Record<string, unknown> = {}, opts: { uid?: string; now?: number } = {}) {
    const body = {
      platform: 'recgov',
      facilityId: '232447',
      campgroundName: 'Upper Pines',
      startDate: '2027-06-01',
      endDate: '2027-06-30',
      ...over,
    }
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
    req.method = 'POST'
    req.url = '/api/watches'
    req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: opts.uid ?? USER, email: 'camper@example.com' })}` }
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
    await handleWatchRoutes(req, res, { fetchImpl, now: () => opts.now ?? NOW })
    return { status: state.status, json: state.body ? JSON.parse(state.body) : null }
  }
  const saved = () => getDb().select().from(watches).all()

  beforeEach(() => {
    __resetWatchRouteForTests()
    __resetProviderRefusalForTests()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'campscout-create-'))
    prevPath = process.env.DATABASE_PATH
    prevSecret = process.env.SESSION_SECRET
    prevFlybookKey = process.env.FLYBOOK_API_KEY_12345
    delete process.env.FLYBOOK_API_KEY_12345
    // Flybook watches are off by default. The cases below still cover its checks for when it is on.
    prevFlybookEnabled = process.env.FLYBOOK_ENABLED
    process.env.FLYBOOK_ENABLED = 'true'
    process.env.DATABASE_PATH = join(dir, 'create.sqlite')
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
    errorSpy.mockRestore()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
    if (prevFlybookEnabled === undefined) delete process.env.FLYBOOK_ENABLED
    else process.env.FLYBOOK_ENABLED = prevFlybookEnabled
    if (prevFlybookKey !== undefined) process.env.FLYBOOK_API_KEY_12345 = prevFlybookKey
    rmSync(dir, { recursive: true, force: true })
  })

  describe('a Flybook campground (Sly Park)', () => {
    const SLY_PARK = { platform: 'flybook', facilityId: '356', campgroundName: 'Sly Park' }
    let prevKey: string | undefined

    // With a key set, the Flybook check really would call out, so "no call" means something.
    beforeEach(() => {
      prevKey = process.env.FLYBOOK_API_KEY_356
      process.env.FLYBOOK_API_KEY_356 = 'dummy'
    })
    afterEach(() => {
      if (prevKey === undefined) delete process.env.FLYBOOK_API_KEY_356
      else process.env.FLYBOOK_API_KEY_356 = prevKey
    })

    it.each([undefined, 'false', '1'])('is refused when FLYBOOK_ENABLED is %s: no call, nothing saved', async (value) => {
      if (value === undefined) delete process.env.FLYBOOK_ENABLED
      else process.env.FLYBOOK_ENABLED = value
      const ok = upstream()
      const r = await create(ok.impl, SLY_PARK)
      expect(r.status).toBe(400)
      expect(r.json.error).toMatch(/Recreation\.gov campgrounds work/)
      expect(ok.calls).toHaveLength(0)
      expect(saved()).toHaveLength(0)
      // Recreation.gov is not affected.
      expect((await create(ok.impl)).status).toBe(201)
    })

    it('is checked and saved once it is turned on', async () => {
      const ok = upstream()
      expect((await create(ok.impl, SLY_PARK)).status).toBe(201)
      expect(ok.calls).toEqual([expect.stringContaining('go.theflybook.com')])
    })

    it('cannot be resumed while it is off, but can still be paused', async () => {
      const { json } = await create(upstream().impl, SLY_PARK)
      delete process.env.FLYBOOK_ENABLED
      const patch = async (status: string) => {
        const req = Readable.from([Buffer.from(JSON.stringify({ status }))]) as unknown as IncomingMessage
        req.method = 'PATCH'
        req.url = `/api/watches/${json.watch.id}`
        req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
        let code = 0
        const res = {
          writeHead(c: number) {
            code = c
            return res
          },
          setHeader() {},
          end() {},
        } as unknown as ServerResponse
        await handleWatchRoutes(req, res, { now: () => NOW })
        return code
      }
      expect(await patch('paused')).toBe(200)
      expect(await patch('active')).toBe(400)
      expect(saved()[0].status).toBe('paused')
      process.env.FLYBOOK_ENABLED = 'true'
      expect(await patch('active')).toBe(200)
    })
  })

  describe('how often', () => {
    it('lets one account cause only so many checks a minute, even when nothing is saved', async () => {
      const missing = upstream(404)
      for (let i = 0; i < MAX_CREATE_CHECKS_PER_MINUTE; i += 1) {
        expect((await create(missing.impl, { facilityId: String(9000 + i) })).status).toBe(400)
      }
      const refused = await create(missing.impl, { facilityId: '9999' })
      expect(refused.status).toBe(429)
      expect(refused.json.code).toBe('rate_limited')
      expect(missing.calls).toHaveLength(MAX_CREATE_CHECKS_PER_MINUTE)
      expect(saved()).toHaveLength(0)
    })

    it('does not limit another account, and lets the first one back in a minute later', async () => {
      const ok = upstream()
      for (let i = 0; i < MAX_CREATE_CHECKS_PER_MINUTE; i += 1) await create(upstream(404).impl, { facilityId: String(9000 + i) })
      expect((await create(ok.impl, {}, { uid: OTHER })).status).toBe(201)
      expect((await create(ok.impl, {}, { now: NOW + 59_000 })).status).toBe(429)
      expect((await create(ok.impl, {}, { now: NOW + 60_000 })).status).toBe(201)
    })

    it('does not count a request that is rejected before the check', async () => {
      const ok = upstream()
      for (let i = 0; i < MAX_CREATE_CHECKS_PER_MINUTE + 5; i += 1) {
        expect((await create(ok.impl, { endDate: '9999-12-31' })).status).toBe(400)
      }
      expect(ok.calls).toHaveLength(0)
      expect((await create(ok.impl)).status).toBe(201)
    })
  })

  describe('the shared pause', () => {
    it('makes no call while the booking site is refusing us, and still saves the watch', async () => {
      noteProviderResult('recgov', { ok: false, status: 403 }, 'watcher', NOW, { alert: async () => {} })
      const ok = upstream()
      const r = await create(ok.impl)
      expect(ok.calls).toHaveLength(0)
      expect(r.status).toBe(201)
    })

    it.each([
      ['recgov', 'abc'],
      ['recgov', '../../x?y=1'],
      ['recgov', '9'.repeat(64)],
      ['recgov', '12 34'],
      ['flybook', 'not-a-number'],
      ['flybook', '0'],
      ['flybook', '-5'],
      ['flybook', '1.5'],
    ])('still rejects a malformed %s id (%s) while paused, with no call', async (platform, facilityId) => {
      noteProviderResult(platform, { ok: false, status: 403 }, 'watcher', NOW, { alert: async () => {} })
      const ok = upstream()
      const r = await create(ok.impl, { platform, facilityId })
      expect(r.status).toBe(400)
      expect(ok.calls).toHaveLength(0)
      expect(saved()).toHaveLength(0)
    })

    it.each([
      ['recgov', 'abc'],
      ['recgov', '9'.repeat(64)],
      ['flybook', 'not-a-number'],
    ])('rejects a malformed %s id (%s) when not paused, without spending a check', async (platform, facilityId) => {
      const ok = upstream()
      for (let i = 0; i < MAX_CREATE_CHECKS_PER_MINUTE + 2; i += 1) {
        expect((await create(ok.impl, { platform, facilityId })).status).toBe(400)
      }
      expect(ok.calls).toHaveLength(0)
      expect((await create(ok.impl)).status).toBe(201)
    })

    it('tells the watcher and the page when the check itself is refused', async () => {
      const refusing = upstream(403)
      const r = await create(refusing.impl)
      // Unchanged: a failed check that is not a 404 does not block the watch.
      expect(r.status).toBe(201)
      expect(isProviderPaused('recgov', NOW + 1)).toBe(true)
      // The next create makes no call.
      await create(refusing.impl, { facilityId: '232450' })
      expect(refusing.calls).toHaveLength(1)
    })

    it('does not count a 404, which is an ordinary answer', async () => {
      const missing = upstream(404)
      for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE + 1; i += 1) await create(missing.impl, { facilityId: String(9000 + i) })
      expect(isProviderPaused('recgov', NOW + 1)).toBe(false)
    })

    it('does not count a check that never left the machine', async () => {
      const ok = upstream()
      // A Flybook account with no key.
      for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE + 1; i += 1) {
        await create(ok.impl, { platform: 'flybook', facilityId: '12345' })
      }
      expect(ok.calls).toHaveLength(0)
      expect(isProviderPaused('flybook', NOW + 1)).toBe(false)
    })
  })

  describe('a body that is not a JSON object', () => {
    async function raw(method: string, url: string, text: string) {
      const req = Readable.from([Buffer.from(text)]) as unknown as IncomingMessage
      req.method = method
      req.url = url
      req.headers = { cookie: `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.com' })}` }
      const state = { status: 0, body: '' }
      const res = {
        writeHead(status: number) {
          state.status = status
          return res
        },
        setHeader() {},
        end(body?: string) {
          state.body = body ?? ''
        },
      } as unknown as ServerResponse
      await handleWatchRoutes(req, res, { fetchImpl: upstream().impl, now: () => NOW })
      return { status: state.status, error: state.body ? JSON.parse(state.body).error : '' }
    }

    it.each(['null', '[]', '[{"status":"paused"}]', '"x"', '5'])('answers "Invalid JSON body" to %s on create and on update', async (text) => {
      const created = await create(upstream().impl)
      expect(await raw('POST', '/api/watches', text)).toEqual({ status: 400, error: 'Invalid JSON body.' })
      expect(await raw('PATCH', `/api/watches/${created.json.watch.id}`, text)).toEqual({ status: 400, error: 'Invalid JSON body.' })
    })
  })
})
