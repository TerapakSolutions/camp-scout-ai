/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, watches } from '../db/schema.js'
import { MAX_MONTHS_PER_WATCH, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// A watch row that is already saved with an enormous date range must not make one tick enormous:
// ticks run one at a time, so it would starve every other watch.
describe('the watcher and a watch with an enormous date range', () => {
  let dir: string
  let prevPath: string | undefined
  const start = new Date('2026-12-11T18:00:00Z')

  function countingFetch() {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ campsites: {} }) }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  function addWatch(id: string, startDate: string, endDate: string) {
    const db = getDb()
    const userId = db.select().from(users).get()!.id
    db.insert(watches)
      .values({ id, userId, platform: 'recgov', facilityId: '232447', campgroundName: id, startDate, endDate, minNights: 1, status: 'active' })
      .run()
  }

  beforeEach(() => {
    __resetProviderRefusalForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-span-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'span.sqlite')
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

  const tick = (fetchImpl: typeof fetch) =>
    runOneTick(getDb(), { now: () => start, fetchImpl, fetchSpacingMs: 0, defaultPollIntervalSeconds: 0 })

  it('reads at most a bounded number of months for a watch that ends in the year 9999', async () => {
    addWatch('huge', '2026-12-01', '9999-12-31')
    const upstream = countingFetch()
    await tick(upstream.impl)
    expect(upstream.calls.length).toBe(MAX_MONTHS_PER_WATCH)
    // The months read are the nearest ones, starting with this month.
    expect(upstream.calls[0]).toContain(encodeURIComponent('2026-12-01'))
  })

  it('does not walk through centuries for a watch that starts in the year 0001', async () => {
    addWatch('old', '0001-01-01', '2027-01-31')
    const upstream = countingFetch()
    const began = Date.now()
    await tick(upstream.impl)
    expect(upstream.calls).toHaveLength(2)
    expect(Date.now() - began).toBeLessThan(2_000)
  })

  it('still reads every month of an ordinary watch', async () => {
    addWatch('normal', '2027-06-15', '2027-08-15')
    const upstream = countingFetch()
    await tick(upstream.impl)
    expect(upstream.calls).toHaveLength(3)
  })
})
