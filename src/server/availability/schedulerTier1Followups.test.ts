/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { __resetPendingAlertsForTests, pendingAlertCount, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

describe('watcher follow-ups', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let sms: string[]
  let logs: Array<{ msg: string; extra?: Record<string, unknown> }>
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  const body = (state: string) => ({
    campsites: { '1': { campsite_id: '1', site: 'A1', loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } } },
  })
  /** The booking site: `answer` decides the HTTP status and night state for each call. */
  function upstream(answer: (url: string) => { status: number; state?: string }) {
    const calls: string[] = []
    const impl = (async (url: string) => {
      calls.push(String(url))
      const a = answer(String(url))
      return { ok: a.status === 200, status: a.status, statusText: 'x', json: async () => body(a.state ?? 'Reserved') }
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  function addWatch(id: string, over: Record<string, unknown> = {}) {
    getDb()
      .insert(watches)
      .values({ id, userId, platform: 'recgov', facilityId: '232447', campgroundName: id, startDate: '2027-01-01', endDate: '2027-01-31', minNights: 1, status: 'active', ...over })
      .run()
  }
  const row = (id: string) => getDb().select().from(watches).where(eq(watches.id, id)).get()!
  const run = (fetchImpl: typeof fetch, at: Date, maxSmsPerTick = 10) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick,
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: {
        smsDeps: {
          fetchImpl: (async (_url: string, init: RequestInit) => {
            sms.push(decodeURIComponent(String(init.body).replace(/\+/g, ' ')))
            return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
          }) as unknown as typeof fetch,
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
        },
      },
    })

  beforeEach(() => {
    sms = []
    logs = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-t1-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 't1.sqlite')
    __resetDbForTests(null)
    userId = randomUUID()
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com', name: 'C' }).run()
    db.insert(userSettings).values({ userId, phone: '+15550001111', smsEnabled: true, emailEnabled: false }).run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  // A watch can cover several months. If one month reads fine, the watch can still find a site,
  // so one "not found" month must not put the whole watch on the slow retry.
  describe('a watch where only one of its months is not found', () => {
    const feb404 = (state: string) =>
      upstream((url) => (url.includes(encodeURIComponent('2027-02-01')) ? { status: 404 } : { status: 200, state }))

    it('is not marked as a campground that was not found', async () => {
      addWatch('two', { endDate: '2027-02-28' })
      const site = feb404('Reserved')
      await run(site.impl, start)
      expect(site.calls).toHaveLength(2)
      expect(row('two').lastPollStatus).not.toMatch(/not found/)
      expect(row('two').lastPollStatus).toMatch(/^error/)
    })

    it('is read again at the ordinary interval, and still alerts', async () => {
      addWatch('two', { endDate: '2027-02-28' })
      await run(feb404('Reserved').impl, start)
      const next = feb404('Available')
      await run(next.impl, later(301))
      expect(next.calls).toHaveLength(2)
      expect(sms).toHaveLength(1)
    })

    it('a watch with every month not found is still slowed', async () => {
      addWatch('gone', { endDate: '2027-02-28' })
      const site = upstream(() => ({ status: 404 }))
      await run(site.impl, start)
      expect(row('gone').lastPollStatus).toMatch(/not found/)
      await run(site.impl, later(301))
      expect(site.calls).toHaveLength(2)
    })
  })

  describe('held alerts', () => {
    it('logs a held alert that is dropped because it no longer qualifies', async () => {
      addWatch('w')
      await run(upstream(() => ({ status: 200, state: 'Reserved' })).impl, start)
      await run(upstream(() => ({ status: 200, state: 'Available' })).impl, later(300), 0)
      expect(pendingAlertCount()).toBe(1)
      await run(upstream(() => ({ status: 200, state: 'Reserved' })).impl, later(600))
      expect(sms).toEqual([])
      const stale = logs.filter((l) => l.msg === 'watch_held_alert_stale')
      expect(stale).toHaveLength(1)
      expect(stale[0].extra).toMatchObject({ watchId: 'w', held: 1, stale: 1 })
    })

    it('does not log when every held alert is still good', async () => {
      addWatch('w')
      await run(upstream(() => ({ status: 200, state: 'Reserved' })).impl, start)
      await run(upstream(() => ({ status: 200, state: 'Available' })).impl, later(300), 0)
      await run(upstream(() => ({ status: 200, state: 'Available' })).impl, later(330))
      expect(sms).toHaveLength(1)
      expect(logs.filter((l) => l.msg === 'watch_held_alert_stale')).toHaveLength(0)
    })

    it('holds one alert, not two, when the same night frees twice before it can be sent', async () => {
      addWatch('w')
      const at = (state: string) => upstream(() => ({ status: 200, state })).impl
      await run(at('Reserved'), start)
      await run(at('Available'), later(300), 0) // found, held
      await run(at('Reserved'), later(600), 0) // taken again; nothing can be sent, so still held
      await run(at('Available'), later(900), 0) // frees again: found a second time
      await run(at('Available'), later(930)) // room to send now
      expect(sms).toHaveLength(1)
      expect(sms[0]).not.toMatch(/openings/)
      expect(getDb().select().from(alertsSent).all()).toHaveLength(1)
    })
  })
})
