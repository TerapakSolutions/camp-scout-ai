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

// A held alert is sent on a later tick. By then the run of nights that earned it may be shorter,
// or the watch may ask for more. It must be judged again as the watch and the site are NOW.
describe('a held alert is judged again before it is sent', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let sms: string[]
  let logs: Array<{ msg: string; extra?: Record<string, unknown> }>
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)
  const NIGHTS = ['2027-01-15', '2027-01-16', '2027-01-17']

  /** One site, with the given state for each of the three nights. */
  const site = (states: string[], sites = 1) =>
    (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        campsites: Object.fromEntries(
          Array.from({ length: sites }, (_, i) => [
            String(i + 1),
            {
              campsite_id: String(i + 1),
              site: `A${i + 1}`,
              loop: 'L',
              availabilities: Object.fromEntries(NIGHTS.map((n, k) => [`${n}T00:00:00Z`, states[k]])),
            },
          ]),
        ),
      }),
    })) as unknown as typeof fetch

  function addWatch(id: string, minNights: number) {
    getDb()
      .insert(watches)
      .values({ id, userId, platform: 'recgov', facilityId: '232447', campgroundName: id, startDate: '2027-01-01', endDate: '2027-01-31', minNights, status: 'active' })
      .run()
  }
  const run = (fetchImpl: typeof fetch, at: Date, maxSmsPerTick: number) =>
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
  const sentRows = () => getDb().select().from(alertsSent).all()

  beforeEach(() => {
    sms = []
    logs = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-recheck-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'recheck.sqlite')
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

  /** Three nights free up while the tick has no room to send, so the alert is held. */
  async function holdThreeNightRun(minNights: number) {
    addWatch('w', minNights)
    await run(site(['Reserved', 'Reserved', 'Reserved']), start, 10)
    await run(site(['Available', 'Available', 'Available']), later(300), 0)
    expect(sentRows()).toHaveLength(0)
    expect(pendingAlertCount()).toBe(1)
  }

  it('is dropped when the run of nights is now shorter than the watch asks for', async () => {
    await holdThreeNightRun(3)
    // Someone books the second night. The first night is still open, but only for one night.
    await run(site(['Available', 'Reserved', 'Available']), later(600), 10)
    expect(sms).toEqual([])
    expect(sentRows()).toHaveLength(0)
    expect(pendingAlertCount()).toBe(0)
  })

  it('is dropped when the watch now asks for more nights than are open', async () => {
    await holdThreeNightRun(1)
    getDb().update(watches).set({ minNights: 4 }).where(eq(watches.id, 'w')).run()
    await run(site(['Available', 'Available', 'Available']), later(330), 10)
    expect(sms).toEqual([])
    expect(sentRows()).toHaveLength(0)
  })

  it('is dropped when the watch dates no longer cover the night', async () => {
    await holdThreeNightRun(1)
    getDb().update(watches).set({ startDate: '2027-01-20' }).where(eq(watches.id, 'w')).run()
    await run(site(['Available', 'Available', 'Available']), later(330), 10)
    expect(sms).toEqual([])
  })

  it('reports the number of nights open now, not when it was found', async () => {
    // The watch wants two nights or more. Night one (a three-night run) and night two (two
    // nights) are held. Then the third night is booked.
    await holdThreeNightRun(2)
    await run(site(['Available', 'Available', 'Reserved']), later(600), 10)
    // Night one now starts a two-night run. Night two is down to one night and is dropped.
    expect(sms).toHaveLength(1)
    expect(sms[0]).toContain('2027-01-15')
    expect(sms[0]).toMatch(/2 nts/)
    expect(sentRows().map((r) => r.dedupKey)).toEqual(['w|1|2027-01-15'])
  })

  it('still sends an unchanged held alert', async () => {
    await holdThreeNightRun(3)
    const tick = await run(site(['Available', 'Available', 'Available']), later(330), 10)
    expect(tick.fetches).toBe(0)
    expect(sms.join('\n')).toMatch(/3 nts/)
  })

  it('logs how many alerts it could not hold', async () => {
    addWatch('w', 1)
    await run(site(['Reserved', 'Reserved', 'Reserved'], 20), start, 10)
    // 20 sites x 3 nights = 60 alerts for one watch; 50 can be held.
    await run(site(['Available', 'Available', 'Available'], 20), later(300), 0)
    const dropped = logs.filter((l) => l.msg === 'watch_pending_alert_dropped')
    expect(dropped).toHaveLength(1)
    expect(dropped[0].extra).toMatchObject({ watchId: 'w', dropped: 10 })
  })
})
