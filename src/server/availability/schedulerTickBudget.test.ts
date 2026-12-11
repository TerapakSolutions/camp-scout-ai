/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { MAX_FETCHES_PER_TICK, runOneTick } from './scheduler.js'
import { PROVIDER_PAUSE_MS, __resetProviderRefusalForTests, noteProviderResult } from './providerRefusal.js'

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
    // Never polled, and created before either of the others was last polled.
    addWatch('never', '2003', { createdAt: later(-5000).toISOString() })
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

  describe('whose turn it is', () => {
    it('queues a watch that has never been polled by its age, not ahead of everyone', async () => {
      addWatch('polled', '7001', { lastPolledAt: later(-600).toISOString(), createdAt: later(-90_000).toISOString() })
      addWatch('waiting', '7002', { createdAt: later(-3600).toISOString() })
      addWatch('brand-new', '7003', { createdAt: later(-1).toISOString() })
      // Room for two watches.
      const summary = await tick(countingFetch().impl, start, 6)
      expect(summary.watchesDeferred).toBe(1)
      expect(row('waiting').lastPolledAt).toBe(start.toISOString())
      expect(row('polled').lastPolledAt).toBe(start.toISOString())
      expect(row('brand-new').lastPolledAt).toBeNull()
    })

    it('does not let an account that keeps re-creating its watches take every turn', async () => {
      for (let i = 0; i < 4; i += 1) addWatch(`victim${i}`, String(7100 + i), { createdAt: later(-86_400).toISOString() })
      let clock = start
      for (let round = 0; round < 12; round += 1) {
        // Before each tick the greedy account deletes its watches and creates fresh ones.
        getDb().delete(watches).where(eq(watches.campgroundName, 'greedy')).run()
        for (let i = 0; i < 4; i += 1) {
          addWatch(randomUUID(), String(7200 + round * 10 + i), { campgroundName: 'greedy', createdAt: clock.toISOString() })
        }
        await tick(countingFetch().impl, clock, 6)
        clock = new Date(clock.getTime() + 30_000)
      }
      // Six minutes of ticks, room for two watches a tick: every victim has been polled, and
      // none has waited much more than one poll interval.
      for (let i = 0; i < 4; i += 1) {
        const last = row(`victim${i}`).lastPolledAt
        expect(last).toBeTruthy()
        expect(clock.getTime() - Date.parse(last as string)).toBeLessThanOrEqual(330_000)
      }
    })
  })

  describe('alerts', () => {
    const sms: string[] = []
    const dispatchDeps = {
      smsDeps: {
        fetchImpl: (async (_url: string, init: RequestInit) => {
          sms.push(String(init.body))
          return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
        }) as unknown as typeof fetch,
        accountSid: 'ACtest',
        authToken: 'tok',
        fromNumber: '+15559990000',
      },
    }
    const site = (state: string) =>
      (async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          campsites: { '1': { campsite_id: '1', site: 'A1', loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } } },
        }),
      })) as unknown as typeof fetch
    const run = (fetchImpl: typeof fetch, at: Date, maxFetchesPerTick: number) =>
      runOneTick(getDb(), { now: () => at, fetchImpl, fetchSpacingMs: 0, defaultPollIntervalSeconds: 300, maxFetchesPerTick, dispatchDeps })
    const alertedWatches = () => getDb().select().from(alertsSent).all().map((a) => a.watchId).sort()

    beforeEach(() => {
      sms.length = 0
      getDb().update(userSettings).set({ phone: '+15550001111', smsEnabled: true }).run()
    })

    it('alerts a watch left for the next tick when a month it shares is read this tick', async () => {
      // A watches January. B watches January and February on the same campground.
      addWatch('A', '232447', { startDate: '2027-01-01', endDate: '2027-01-31' })
      addWatch('B', '232447', { startDate: '2027-01-01', endDate: '2027-02-28' })
      await run(site('Reserved'), start, 60)
      expect(alertedWatches()).toEqual([])

      // The site frees up. The budget fits A only: B needs February too.
      const summary = await run(site('Available'), later(300), 1)
      expect(summary.watchesDeferred).toBe(1)
      expect(alertedWatches()).toEqual(['A', 'B'])
      // B was not polled: it keeps its place in the queue.
      expect(row('B').lastPolledAt).toBe(start.toISOString())
    })

    it('alerts a watch that is not due when another watch reads its campground', async () => {
      addWatch('A', '232447', { startDate: '2027-01-01', endDate: '2027-01-31' })
      addWatch('B', '232447', { startDate: '2027-01-01', endDate: '2027-01-31' })
      await run(site('Reserved'), start, 60)
      // B alone is polled again later, so the two fall out of step.
      getDb().update(watches).set({ lastPolledAt: later(200).toISOString() }).where(eq(watches.id, 'B')).run()

      // A is due; B is not. The site frees up and A's poll reads it.
      await run(site('Available'), later(300), 60)
      expect(alertedWatches()).toEqual(['A', 'B'])
      expect(row('B').lastPolledAt).toBe(later(200).toISOString())
    })

    it('does not alert a paused or expired watch that shares the campground', async () => {
      addWatch('A', '232447', { startDate: '2027-01-01', endDate: '2027-01-31' })
      addWatch('P', '232447', { startDate: '2027-01-01', endDate: '2027-01-31', status: 'paused' })
      addWatch('E', '232447', { startDate: '2027-01-01', endDate: '2027-01-31', status: 'expired' })
      await run(site('Reserved'), start, 60)
      await run(site('Available'), later(300), 60)
      expect(alertedWatches()).toEqual(['A'])
    })
  })

  it('holds the budget when a pause ends while the tick is running', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    noteProviderResult('recgov', { ok: false, status: 403 }, 'watcher', start.getTime(), { alert: async () => {} })
    errorSpy.mockRestore()
    for (let i = 0; i < 20; i += 1) addWatch(`p${i}`, String(8000 + i))
    // The tick is planned half a second before the pause ends; the clock then moves on.
    let at = start.getTime() + PROVIDER_PAUSE_MS - 500
    const upstream = countingFetch()
    await runOneTick(getDb(), {
      now: () => {
        const value = new Date(at)
        at += 1_000
        return value
      },
      fetchImpl: upstream.impl,
      fetchSpacingMs: 0,
      maxFetchesPerTick: 5,
    })
    // Planned as paused, at no cost: so no call may go out for them in this tick.
    expect(upstream.calls).toHaveLength(0)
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
