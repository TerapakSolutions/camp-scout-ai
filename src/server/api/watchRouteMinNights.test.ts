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

// Number() turns true into 1, "0x10" into 16 and [3] into 3. None of those is a number of nights
// a person typed, so none of them may be saved as one.
describe('minimum nights must be a plain whole number', () => {
  const NOW = Date.parse('2026-12-11T18:00:00Z')
  const USER = randomUUID()
  let dir: string
  let prevPath: string | undefined
  let prevSecret: string | undefined

  const probe = (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ campsites: {} }),
  })) as unknown as typeof fetch

  async function call(method: string, url: string, body?: unknown) {
    const payload = body != null ? [Buffer.from(JSON.stringify(body))] : []
    const req = Readable.from(payload) as unknown as IncomingMessage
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
      end(text?: string) {
        state.body = text ?? ''
      },
    } as unknown as ServerResponse
    await handleWatchRoutes(req, res, { fetchImpl: probe, now: () => NOW })
    return { status: state.status, json: state.body ? JSON.parse(state.body) : null }
  }

  const create = (minNights: unknown) =>
    call('POST', '/api/watches', {
      platform: 'recgov',
      facilityId: '232447',
      campgroundName: 'Upper Pines',
      startDate: '2027-06-01',
      endDate: '2027-06-30',
      minNights,
    })
  const saved = () => getDb().select().from(watches).all()

  beforeEach(() => {
    __resetWatchRouteForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-nights-'))
    prevPath = process.env.DATABASE_PATH
    prevSecret = process.env.SESSION_SECRET
    process.env.DATABASE_PATH = join(dir, 'nights.sqlite')
    process.env.SESSION_SECRET = 'test-secret-at-least-16-chars-long'
    __resetDbForTests(null)
    getDb().insert(users).values({ id: USER, googleSub: 'sub-a', email: 'a@example.com', name: 'A' }).run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['true', true],
    ['a hex string', '0x10'],
    ['a list', [3]],
    ['an object', { n: 3 }],
    ['exponent text', '1e1'],
    ['padded text', ' 3 '],
  ])('rejects %s when creating a watch', async (_label, value) => {
    const r = await create(value)
    expect(r.status).toBe(400)
    expect(saved()).toHaveLength(0)
  })

  it.each([
    ['true', true],
    ['a hex string', '0x10'],
    ['a list', [3]],
  ])('rejects %s when changing a watch', async (_label, value) => {
    const made = await create(2)
    expect(made.status).toBe(201)
    const r = await call('PATCH', `/api/watches/${made.json.watch.id}`, { minNights: value })
    expect(r.status).toBe(400)
    expect(saved()[0].minNights).toBe(2)
  })

  it('still accepts a whole number, given as a number or as digits', async () => {
    const asNumber = await create(3)
    expect(asNumber.status).toBe(201)
    expect(asNumber.json.watch.minNights).toBe(3)
    const asText = await create('4')
    expect(asText.status).toBe(201)
    expect(asText.json.watch.minNights).toBe(4)
  })

  it('still treats a missing value as one night', async () => {
    const r = await create(undefined)
    expect(r.status).toBe(201)
    expect(r.json.watch.minNights).toBe(1)
  })
})
