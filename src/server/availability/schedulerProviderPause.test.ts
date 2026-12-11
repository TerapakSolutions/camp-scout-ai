/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, watches } from '../db/schema.js'
import { PAUSED_POLL_STATUS, runOneTick } from './scheduler.js'
import {
  PROVIDER_PAUSE_MS,
  __resetProviderRefusalForTests,
  isProviderPaused,
  noteProviderResult,
  setProviderRefusalAlert,
} from './providerRefusal.js'

// The watcher and the campground page read Recreation.gov from ONE address. A refusal seen by
// either must stop both (Tier 2 on #91, 2026-12-11).
describe('the watcher and a refusal by the booking site', () => {
  let dir: string
  let prevPath: string | undefined
  let errorSpy: jest.SpyInstance
  const start = new Date('2026-07-20T12:00:00Z')

  function countingFetch(status: number) {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      return {
        ok: status === 200,
        status,
        statusText: 'x',
        json: async () => ({ campsites: { '1': { campsite_id: '1', site: 'A', availabilities: {} } } }),
      }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  const tick = (fetchImpl: typeof fetch, at: Date) =>
    runOneTick(getDb(), { now: () => at, fetchImpl, fetchSpacingMs: 0, defaultPollIntervalSeconds: 0 })

  const watchStatus = (id: string) =>
    getDb().select().from(watches).where(eq(watches.id, id)).get()?.lastPollStatus

  beforeEach(() => {
    __resetProviderRefusalForTests()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'campscout-pause-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'sched.sqlite')
    __resetDbForTests(null)
    const db = getDb()
    const userId = randomUUID()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com', name: 'C' }).run()
    db.insert(userSettings).values({ userId, smsEnabled: false, emailEnabled: false }).run()
    const watch = (id: string, facilityId: string) => ({
      id,
      userId,
      platform: 'recgov',
      facilityId,
      campgroundName: id,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      minNights: 1,
      status: 'active' as const,
    })
    db.insert(watches).values([watch('w1', '232447'), watch('w2', '232450'), watch('w3', '232449')]).run()
  })

  afterEach(() => {
    errorSpy.mockRestore()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('stops calling after the first 403 in a tick, and pauses the platform', async () => {
    const refusing = countingFetch(403)
    await tick(refusing.impl, start)
    // Three campgrounds were due. Only the first call may go out.
    expect(refusing.calls).toHaveLength(1)
    expect(isProviderPaused('recgov', start.getTime())).toBe(true)
  })

  it('makes no call at all while the platform is paused, and says so on the watch', async () => {
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', start.getTime(), { alert: async () => {} })
    const upstream = countingFetch(200)
    await tick(upstream.impl, new Date(start.getTime() + 60_000))
    expect(upstream.calls).toHaveLength(0)
    expect(watchStatus('w1')).toBe('paused: the booking site refused us; retrying soon')
  })

  it('polls again once the pause is over', async () => {
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', start.getTime(), { alert: async () => {} })
    const upstream = countingFetch(200)
    await tick(upstream.impl, new Date(start.getTime() + PROVIDER_PAUSE_MS))
    expect(upstream.calls).toHaveLength(3)
    expect(watchStatus('w1')).toBe('ok')
  })

  it('does not count a result when no call left the machine (a Flybook watch with no key)', async () => {
    const db = getDb()
    const userId = db.select().from(users).get()!.id
    db.delete(watches).run()
    db.insert(watches)
      .values({
        id: 'fb',
        userId,
        platform: 'flybook',
        facilityId: '12345',
        campgroundName: 'No key',
        startDate: '2026-08-01',
        endDate: '2027-01-31',
        minNights: 1,
        status: 'active',
      })
      .run()
    const alerts: string[] = []
    setProviderRefusalAlert((message) => void alerts.push(message))
    const prevKey = process.env.FLYBOOK_API_KEY_12345
    delete process.env.FLYBOOK_API_KEY_12345
    const upstream = countingFetch(200)
    try {
      await tick(upstream.impl, start)
    } finally {
      if (prevKey !== undefined) process.env.FLYBOOK_API_KEY_12345 = prevKey
    }
    expect(upstream.calls).toHaveLength(0)
    expect(isProviderPaused('flybook', start.getTime())).toBe(false)
    expect(alerts).toHaveLength(0)
  })

  it('polls on the FIRST tick after a pause ends: a skipped watch is not marked as polled', async () => {
    // Real poll interval (300 s). A blip: the network drops every call for one tick.
    const blip = (async () => {
      throw new Error('socket hang up')
    }) as unknown as typeof fetch
    const real = (fetchImpl: typeof fetch, at: Date) =>
      runOneTick(getDb(), { now: () => at, fetchImpl, fetchSpacingMs: 0, defaultPollIntervalSeconds: 300 })
    const db = getDb()
    const userId = db.select().from(users).get()!.id
    for (const id of ['w4', 'w5', 'w6']) {
      db.insert(watches)
        .values({
          id,
          userId,
          platform: 'recgov',
          facilityId: `9000${id.slice(1)}`,
          campgroundName: id,
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          minNights: 1,
          status: 'active',
        })
        .run()
    }
    const lastPolled = (id: string) => db.select().from(watches).where(eq(watches.id, id)).get()?.lastPolledAt

    await real(blip, start)
    expect(isProviderPaused('recgov', start.getTime())).toBe(true)
    // The sixth watch was skipped: it shows paused, and is NOT marked as polled.
    const skipped = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].filter((id) => watchStatus(id) === PAUSED_POLL_STATUS)
    expect(skipped).toHaveLength(1)
    expect(lastPolled(skipped[0])).toBeNull()

    // Ticks during the pause make no call and mark nothing as polled.
    const during = countingFetch(200)
    await real(during.impl, new Date(start.getTime() + 330_000))
    await real(during.impl, new Date(start.getTime() + PROVIDER_PAUSE_MS - 25_000))
    expect(during.calls).toHaveLength(0)

    // The network is back. The first tick after the pause polls every campground.
    const healthy = countingFetch(200)
    await real(healthy.impl, new Date(start.getTime() + PROVIDER_PAUSE_MS))
    expect(healthy.calls).toHaveLength(6)
  })

  it('shows the real error, not "paused", on a watch that had one', async () => {
    const db = getDb()
    db.update(watches).set({ endDate: '2026-09-30' }).where(eq(watches.id, 'w1')).run()
    db.delete(watches).where(eq(watches.id, 'w2')).run()
    db.delete(watches).where(eq(watches.id, 'w3')).run()
    // August is refused (403); September is then skipped as paused.
    const refusing = countingFetch(403)
    await tick(refusing.impl, start)
    expect(refusing.calls).toHaveLength(1)
    expect(watchStatus('w1')).toBe('error: blocked by provider (403)')
  })

  it('keeps polling through an ordinary failure', async () => {
    const failing = countingFetch(503)
    await tick(failing.impl, start)
    expect(failing.calls).toHaveLength(3)
    expect(isProviderPaused('recgov', start.getTime())).toBe(false)
  })
})
