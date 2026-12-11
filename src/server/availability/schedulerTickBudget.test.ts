/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, watches } from '../db/schema.js'
import { MAX_FETCHES_PER_TICK, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests, noteProviderResult } from './providerRefusal.js'

// Limits per account do not bound the total. Many accounts can still ask for more calls than fit
// in one poll interval. One tick therefore has a budget of calls, and watches take turns.
describe('the watcher has a budget of calls per tick', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  function countingFetch() {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({ campsites: {} }) }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  function addWatch(id: string, facilityId: string, over: Record<string, unknown> = {}) {
    getDb()
      .insert(watches)
      .values({
        id,
        userId,
        platform: 'recgov',
        facilityId,
        campgroundName: id,
        startDate: '2027-01-01',
        endDate: '2027-03-31',
        minNights: 1,
        status: 'active',
        ...over,
      })
      .run()
  }
  const row = (id: string) => getDb().select().from(watches).where(eq(watches.id, id)).get()!
  const tick = (fetchImpl: typeof fetch, at: Date, maxFetchesPerTick?: number) =>
    runOneTick(getDb(), { now: () => at, fetchImpl, fetchSpacingMs: 0, defaultPollIntervalSeconds: 300, maxFetchesPerTick })

  beforeEach(() => {
    __resetProviderRefusalForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-budget-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'budget.sqlite')
    __resetDbForTests(null)
    userId = randomUUID()
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com', name: 'C' }).run()
    db.insert(userSettings).values({ userId, smsEnabled: false, emailEnabled: false }).run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('has a default budget that fits inside one poll interval at the slowest spacing', () => {
    // 2.5 s spacing plus up to 40% jitter = 3.5 s a call. The poll interval is 300 s.
    expect(MAX_FETCHES_PER_TICK * 3.5).toBeLessThanOrEqual(300)
    expect(MAX_FETCHES_PER_TICK).toBeGreaterThanOrEqual(30)
  })

  it('stops at the budget, and the watches left over go first on the next tick', async () => {
    // 30 watches, 3 months each, all on different campgrounds: 90 calls wanted.
    for (let i = 0; i < 30; i += 1) addWatch(`w${String(i).padStart(2, '0')}`, String(1000 + i))
    const first = countingFetch()
    const summary = await tick(first.impl, start, 60)
    expect(first.calls).toHaveLength(60)
    expect(summary.watchesPolled).toBe(20)
    expect(summary.watchesDeferred).toBe(10)

    // A deferred watch was not polled: nothing is written on it, so it is still due.
    const deferred = Array.from({ length: 30 }, (_, i) => row(`w${String(i).padStart(2, '0')}`)).filter((w) => !w.lastPolledAt)
    expect(deferred).toHaveLength(10)
    expect(deferred.every((w) => w.lastPollStatus == null)).toBe(true)

    // 30 s later only those ten are due, and all of them are read.
    const second = countingFetch()
    const next = await tick(second.impl, later(30), 60)
    expect(second.calls).toHaveLength(30)
    expect(next.watchesDeferred).toBe(0)
    expect(Array.from({ length: 30 }, (_, i) => row(`w${String(i).padStart(2, '0')}`)).every((w) => w.lastPolledAt)).toBe(true)
  })

  it('polls the watch that has waited longest first', async () => {
    addWatch('recent', '2001', { lastPolledAt: later(-400).toISOString() })
    addWatch('oldest', '2002', { lastPolledAt: later(-4000).toISOString() })
    addWatch('never', '2003')
    const upstream = countingFetch()
    // Room for two watches (3 months each).
    await tick(upstream.impl, start, 6)
    expect(row('never').lastPolledAt).toBe(start.toISOString())
    expect(row('oldest').lastPolledAt).toBe(start.toISOString())
    expect(row('recent').lastPolledAt).toBe(later(-400).toISOString())
  })

  it('does not charge twice for a campground-month that two watches share', async () => {
    for (let i = 0; i < 40; i += 1) addWatch(`s${i}`, '232447')
    const upstream = countingFetch()
    // A budget of 4: the first watch needs 3 calls, and every other watch needs none that are new.
    const summary = await tick(upstream.impl, start, 4)
    expect(upstream.calls).toHaveLength(3)
    expect(summary.watchesPolled).toBe(40)
    expect(summary.watchesDeferred).toBe(0)
  })

  it('always polls at least one watch, even one bigger than the budget', async () => {
    addWatch('big', '3001', { startDate: '2027-01-01', endDate: '2027-06-30' })
    addWatch('small', '3002')
    const upstream = countingFetch()
    const summary = await tick(upstream.impl, start, 2)
    expect(upstream.calls).toHaveLength(6)
    expect(summary.watchesPolled).toBe(1)
    expect(summary.watchesDeferred).toBe(1)
  })

  it('does not let watches on a paused booking site use up the budget', async () => {
    // Flybook is refusing us. Its watches make no call, are never marked as polled, and so are
    // always the ones that have waited longest. They must not crowd out the others.
    noteProviderResult('flybook', { ok: false, status: 403 }, 'watcher', start.getTime(), { alert: async () => {} })
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < 10; i += 1) addWatch(`paused${i}`, String(500 + i), { platform: 'flybook' })
    addWatch('live1', '6001')
    addWatch('live2', '6002')
    for (const at of [start, later(30), later(60)]) {
      const upstream = countingFetch()
      const summary = await tick(upstream.impl, at, 6)
      if (at === start) {
        expect(upstream.calls).toHaveLength(6)
        expect(summary.watchesDeferred).toBe(0)
      }
    }
    errorSpy.mockRestore()
    expect(row('live1').lastPolledAt).toBe(start.toISOString())
    expect(row('live2').lastPolledAt).toBe(start.toISOString())
    expect(row('paused0').lastPolledAt).toBeNull()
  })

  it('logs when watches are left for the next tick', async () => {
    for (let i = 0; i < 4; i += 1) addWatch(`l${i}`, String(4000 + i))
    const logged: Array<[string, Record<string, unknown> | undefined]> = []
    await runOneTick(getDb(), {
      now: () => start,
      fetchImpl: countingFetch().impl,
      fetchSpacingMs: 0,
      maxFetchesPerTick: 6,
      logger: (msg, extra) => logged.push([msg, extra]),
    })
    expect(logged.filter(([msg]) => msg === 'watch_tick_budget_reached')).toEqual([
      ['watch_tick_budget_reached', { budget: 6, deferred: 2 }],
    ])
  })
})
