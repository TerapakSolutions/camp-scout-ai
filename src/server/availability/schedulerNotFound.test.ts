/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'
import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, watches } from '../db/schema.js'
import { NOT_FOUND_RETRY_SECONDS, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// A watch on a campground the booking site says does not exist used to be read again every poll,
// forever. Each of those reads spends the shared call budget and can never produce an alert.
describe('the watcher and a campground the booking site cannot find', () => {
  let dir: string
  let prevPath: string | undefined
  const t0 = Date.parse('2026-12-11T18:00:00Z')
  const POLL = 300

  function upstream(statusFor: (url: string) => number) {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      const status = statusFor(String(url))
      return { ok: status === 200, status, statusText: 'x', json: async () => ({ campsites: {} }) }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  function addWatch(id: string, facilityId: string) {
    const db = getDb()
    const userId = db.select().from(users).get()!.id
    db.insert(watches)
      .values({ id, userId, platform: 'recgov', facilityId, campgroundName: id, startDate: '2026-12-12', endDate: '2026-12-20', minNights: 1, status: 'active' })
      .run()
  }
  const row = (id: string) => getDb().select().from(watches).where(eq(watches.id, id)).get()!

  const tickAt = (seconds: number, fetchImpl: typeof fetch) =>
    runOneTick(getDb(), {
      now: () => new Date(t0 + seconds * 1000),
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: POLL,
    })

  beforeEach(() => {
    __resetProviderRefusalForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-notfound-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'nf.sqlite')
    __resetDbForTests(null)
    const db = getDb()
    const userId = randomUUID()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com', name: 'C' }).run()
    db.insert(userSettings).values({ userId, smsEnabled: false, emailEnabled: false }).run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('does not read a not-found campground again at the ordinary poll interval', async () => {
    addWatch('gone', '999999')
    const site = upstream(() => 404)
    await tickAt(0, site.impl)
    expect(site.calls).toHaveLength(1)
    expect(row('gone').lastPollStatus).toMatch(/not found/)

    await tickAt(POLL + 1, site.impl)
    await tickAt(POLL * 5, site.impl)
    expect(site.calls).toHaveLength(1)
  })

  it('tries a not-found campground again after the longer wait', async () => {
    addWatch('gone', '999999')
    const site = upstream(() => 404)
    await tickAt(0, site.impl)
    await tickAt(NOT_FOUND_RETRY_SECONDS - 1, site.impl)
    expect(site.calls).toHaveLength(1)
    await tickAt(NOT_FOUND_RETRY_SECONDS + 1, site.impl)
    expect(site.calls).toHaveLength(2)
  })

  it('goes back to the ordinary interval once the campground is found', async () => {
    addWatch('back', '999999')
    let status = 404
    const site = upstream(() => status)
    await tickAt(0, site.impl)
    status = 200
    await tickAt(NOT_FOUND_RETRY_SECONDS + 1, site.impl)
    expect(row('back').lastPollStatus).toBe('ok')
    await tickAt(NOT_FOUND_RETRY_SECONDS + 1 + POLL + 1, site.impl)
    expect(site.calls).toHaveLength(3)
  })

  it('keeps reading other watches at the ordinary interval', async () => {
    addWatch('gone', '999999')
    addWatch('fine', '232447')
    const site = upstream((url) => (url.includes('999999') ? 404 : 200))
    await tickAt(0, site.impl)
    await tickAt(POLL + 1, site.impl)
    expect(site.calls.filter((u) => u.includes('232447'))).toHaveLength(2)
    expect(site.calls.filter((u) => u.includes('999999'))).toHaveLength(1)
  })

  it('does not slow down a watch that failed for another reason', async () => {
    addWatch('flaky', '232447')
    const site = upstream(() => 500)
    await tickAt(0, site.impl)
    await tickAt(POLL + 1, site.impl)
    expect(site.calls).toHaveLength(2)
  })
})
