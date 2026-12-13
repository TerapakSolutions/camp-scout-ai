/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { __resetPendingAlertsForTests, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// The push sender throws on every call. The real senders do not throw; this pins what the watcher
// does if one ever does.
jest.mock('../notifications/pushoverSender.js', () => ({
  pushoverConfigured: () => true,
  sendPushover: async () => {
    throw new Error('push sender blew up')
  },
}))

// A throw used to leave the dispatch and fail the whole tick. The watcher stores what it read
// before it sends anything, so a change is found only once: every watch later in that tick lost
// its alert for good.
describe('one watcher tick when a sender throws', () => {
  let dir: string
  let prevPath: string | undefined
  let smsBodies: string[]
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  const site = (state: string) =>
    (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        campsites: {
          '1': { campsite_id: '1', site: 'A1', loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } },
        },
      }),
    })) as unknown as typeof fetch

  const logs: Array<{ msg: string; data: Record<string, unknown> }> = []
  const run = (fetchImpl: typeof fetch, at: Date) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick: 10,
      logger: (msg: string, data: Record<string, unknown> = {}) => {
        logs.push({ msg, data })
      },
      dispatchDeps: {
        smsDeps: {
          fetchImpl: (async (_url: string, init: RequestInit) => {
            smsBodies.push(decodeURIComponent(String(init.body).replace(/\+/g, ' ')))
            return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
          }) as unknown as typeof fetch,
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
        },
      },
    })

  beforeEach(() => {
    smsBodies = []
    logs.length = 0
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-tickthrows-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 't.sqlite')
    __resetDbForTests(null)
    const db = getDb()
    for (const [watchId, facilityId, name] of [
      ['w-first', '232447', 'First Camp'],
      ['w-second', '232450', 'Second Camp'],
    ]) {
      const userId = randomUUID()
      db.insert(users).values({ id: userId, googleSub: `sub-${watchId}`, email: `${watchId}@example.com`, name: 'C' }).run()
      db.insert(userSettings).values({ userId, phone: '+15550001111', smsEnabled: true, emailEnabled: false }).run()
      db.insert(watches)
        .values({ id: watchId, userId, platform: 'recgov', facilityId, campgroundName: name, startDate: '2027-01-01', endDate: '2027-01-31', minNights: 1, status: 'active' })
        .run()
    }
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('finishes the tick, and the second watch still gets its alert', async () => {
    await run(site('Reserved'), start)
    await run(site('Available'), later(300))

    expect(smsBodies).toHaveLength(2)
    expect(smsBodies.some((b) => b.includes('First Camp'))).toBe(true)
    expect(smsBodies.some((b) => b.includes('Second Camp'))).toBe(true)

    const rows = getDb().select().from(alertsSent).all()
    expect(rows.map((r) => r.watchId).sort()).toEqual(['w-first', 'w-second'])
    expect(rows.map((r) => r.deliveryStatus)).toEqual(['sent', 'sent'])
  })

  it('reports each thrown send in the tick log', async () => {
    await run(site('Reserved'), start)
    await run(site('Available'), later(300))

    const failed = logs.filter((l) => l.msg === 'watch_alerts_failed')
    expect(failed).toHaveLength(2)
    for (const entry of failed) {
      expect(entry.data.errors).toEqual(['push: threw: push sender blew up'])
    }
  })

  it('does not send either alert again on later ticks', async () => {
    await run(site('Reserved'), start)
    await run(site('Available'), later(300))
    await run(site('Available'), later(600))
    await run(site('Available'), later(900))

    expect(smsBodies).toHaveLength(2)
  })
})
