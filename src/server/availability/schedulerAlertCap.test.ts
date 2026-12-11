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

// One tick sends at most a fixed number of alerts. A read replaces the stored snapshot, so an
// alert that is not sent in the tick that found it would never be found again.
describe('alerts held over when a tick reaches its sending cap', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let sms: string[]
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  const site = (state: string, onCall?: () => void) =>
    (async () => {
      onCall?.()
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          campsites: { '1': { campsite_id: '1', site: 'A1', loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } } },
        }),
      }
    }) as unknown as typeof fetch

  function addWatch(id: string, over: Record<string, unknown> = {}) {
    getDb()
      .insert(watches)
      .values({
        id,
        userId,
        platform: 'recgov',
        facilityId: '232447',
        campgroundName: id,
        startDate: '2027-01-01',
        endDate: '2027-01-31',
        minNights: 1,
        status: 'active',
        ...over,
      })
      .run()
  }
  const run = (fetchImpl: typeof fetch, at: Date, maxSmsPerTick: number) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick,
      dispatchDeps: {
        smsDeps: {
          fetchImpl: (async (_url: string, init: RequestInit) => {
            sms.push(String(init.body))
            return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
          }) as unknown as typeof fetch,
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
        },
      },
    })
  const alerted = () => getDb().select().from(alertsSent).all().map((a) => a.watchId).sort()
  const names = (count: number) => Array.from({ length: count }, (_, i) => `w${String(i).padStart(2, '0')}`)

  beforeEach(() => {
    sms = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-cap-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'cap.sqlite')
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

  it('sends the alerts that did not fit on the following ticks, and none twice', async () => {
    for (const id of names(15)) addWatch(id)
    await run(site('Reserved'), start, 10)
    expect(alerted()).toEqual([])

    // A site frees. Fifteen watches want to hear about it; ten fit in this tick.
    const first = await run(site('Available'), later(300), 10)
    expect(first.alertsSent).toBe(10)
    expect(alerted()).toHaveLength(10)
    expect(pendingAlertCount()).toBe(5)

    // 30 s later nothing is due and nothing is read. The other five are sent now.
    const second = await run(site('Available'), later(330), 10)
    expect(second.fetches).toBe(0)
    expect(second.alertsSent).toBe(5)
    expect(alerted()).toEqual(names(15))
    expect(pendingAlertCount()).toBe(0)

    // Nothing more goes out afterwards.
    await run(site('Available'), later(360), 10)
    await run(site('Available'), later(600), 10)
    expect(sms).toHaveLength(15)
  })

  it('drains a long queue a cap at a time', async () => {
    for (const id of names(7)) addWatch(id)
    await run(site('Reserved'), start, 2)
    await run(site('Available'), later(300), 2)
    expect(alerted()).toHaveLength(2)
    await run(site('Available'), later(330), 2)
    expect(alerted()).toHaveLength(4)
    await run(site('Available'), later(360), 2)
    await run(site('Available'), later(390), 2)
    expect(alerted()).toEqual(names(7))
  })

  it('does not send a held alert once the site has been taken again', async () => {
    addWatch('w00')
    addWatch('w01')
    await run(site('Reserved'), start, 1)
    await run(site('Available'), later(300), 1)
    expect(alerted()).toHaveLength(1)
    expect(pendingAlertCount()).toBe(1)

    // The next poll reads the campground again: the site is reserved.
    await run(site('Reserved'), later(600), 1)
    expect(alerted()).toHaveLength(1)
    expect(pendingAlertCount()).toBe(0)
  })

  it.each(['paused', 'deleted'])('does not send a held alert to a watch that was %s meanwhile', async (what) => {
    addWatch('w00')
    addWatch('w01')
    await run(site('Reserved'), start, 1)
    await run(site('Available'), later(300), 1)
    const waiting = ['w00', 'w01'].find((id) => !alerted().includes(id)) as string
    if (what === 'paused') getDb().update(watches).set({ status: 'paused' }).where(eq(watches.id, waiting)).run()
    else getDb().delete(watches).where(eq(watches.id, waiting)).run()

    await run(site('Available'), later(330), 1)
    expect(alerted()).toHaveLength(1)
    expect(sms).toHaveLength(1)
    expect(pendingAlertCount()).toBe(0)
  })

  describe('a watch that changes while a tick is running', () => {
    it.each(['paused', 'deleted'])('is not alerted if it was %s after the tick began', async (what) => {
      addWatch('keep')
      addWatch('gone')
      await run(site('Reserved'), start, 10)
      // While the booking site is being read, the user pauses or deletes one watch.
      const change = () => {
        if (what === 'paused') getDb().update(watches).set({ status: 'paused' }).where(eq(watches.id, 'gone')).run()
        else getDb().delete(watches).where(eq(watches.id, 'gone')).run()
      }
      await run(site('Available', change), later(300), 10)
      expect(alerted()).toEqual(['keep'])
      expect(sms).toHaveLength(1)
    })

    it('is not alerted as a bystander either', async () => {
      addWatch('due')
      addWatch('bystander')
      await run(site('Reserved'), start, 10)
      // Only "due" is polled this time; "bystander" shares the campground but is not due.
      getDb().update(watches).set({ lastPolledAt: later(250).toISOString() }).where(eq(watches.id, 'bystander')).run()
      const pause = () => getDb().update(watches).set({ status: 'paused' }).where(eq(watches.id, 'bystander')).run()
      await run(site('Available', pause), later(300), 10)
      expect(alerted()).toEqual(['due'])
    })
  })
})
