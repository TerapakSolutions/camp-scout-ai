/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { dispatchMatches } from '../notifications/notifyDispatcher.js'
import { MAX_ALERT_SEND_ATTEMPTS, __resetPendingAlertsForTests, pendingAlertCount, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// A site frees once. If the text about it fails to send (the provider is down for a minute),
// the watcher will not find that change again. The alert used to be recorded as "failed" and then
// blocked for good by its own record.
describe('an alert that failed to send', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let smsAttempts: number
  let smsWorks: boolean
  let delivered: string[]
  let logs: Array<{ msg: string; extra?: Record<string, unknown> }>
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  const site = (state: string) =>
    (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        campsites: { '1': { campsite_id: '1', site: 'A1', loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } } },
      }),
    })) as unknown as typeof fetch

  const dispatchDeps = () => ({
    smsDeps: {
      fetchImpl: (async (_url: string, init: RequestInit) => {
        smsAttempts += 1
        if (!smsWorks) return { ok: false, status: 503, json: async () => ({ message: 'unavailable' }) }
        delivered.push(decodeURIComponent(String(init.body).replace(/\+/g, ' ')))
        return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
      }) as unknown as typeof fetch,
      accountSid: 'ACtest',
      authToken: 'tok',
      fromNumber: '+15559990000',
    },
  })
  const run = (fetchImpl: typeof fetch, at: Date) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: dispatchDeps(),
    })
  const rows = () => getDb().select().from(alertsSent).all()
  const watchRow = () => getDb().select().from(watches).get()!
  const match = { siteId: '1', siteName: 'A1', loop: 'L', date: '2027-01-15', nights: 1 }

  beforeEach(() => {
    smsAttempts = 0
    smsWorks = true
    delivered = []
    logs = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-failed-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'failed.sqlite')
    __resetDbForTests(null)
    userId = randomUUID()
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com', name: 'C' }).run()
    db.insert(userSettings).values({ userId, phone: '+15550001111', smsEnabled: true, emailEnabled: false }).run()
    db.insert(watches)
      .values({ id: 'w', userId, platform: 'recgov', facilityId: '232447', campgroundName: 'w', startDate: '2027-01-01', endDate: '2027-01-31', minNights: 1, status: 'active' })
      .run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  /** The site frees while the text provider is down. */
  async function freeWhileProviderDown() {
    await run(site('Reserved'), start)
    smsWorks = false
    await run(site('Available'), later(300))
    expect(delivered).toEqual([])
    expect(smsAttempts).toBe(1)
  }

  it('is tried again on the next tick, and is sent once the provider is back', async () => {
    await freeWhileProviderDown()
    expect(pendingAlertCount()).toBe(1)
    smsWorks = true
    const next = await run(site('Available'), later(330))
    expect(next.fetches).toBe(0)
    expect(delivered).toHaveLength(1)
    expect(pendingAlertCount()).toBe(0)
    // One record for the night, now marked sent.
    expect(rows()).toHaveLength(1)
    expect(rows()[0].deliveryStatus).toBe('sent')
    // And it is not sent again.
    await run(site('Available'), later(360))
    await run(site('Available'), later(700))
    expect(delivered).toHaveLength(1)
  })

  it('gives up after a fixed number of attempts, and says so in the log', async () => {
    await freeWhileProviderDown()
    for (let i = 1; i <= 10; i += 1) await run(site('Available'), later(300 + 30 * i))
    expect(smsAttempts).toBe(MAX_ALERT_SEND_ATTEMPTS)
    expect(pendingAlertCount()).toBe(0)
    const gaveUp = logs.filter((l) => l.msg === 'watch_alert_send_gave_up')
    expect(gaveUp).toHaveLength(1)
    expect(gaveUp[0].extra).toMatchObject({ watchId: 'w', attempts: MAX_ALERT_SEND_ATTEMPTS })
    expect(rows()).toHaveLength(1)
    expect(rows()[0].deliveryStatus).toBe('failed')
  })

  it('is not retried once the site has been taken again', async () => {
    await freeWhileProviderDown()
    smsWorks = true
    await run(site('Reserved'), later(600))
    expect(delivered).toEqual([])
    expect(smsAttempts).toBe(1)
  })

  it('starts a fresh count of attempts for a later alert', async () => {
    await freeWhileProviderDown()
    for (let i = 1; i <= 10; i += 1) await run(site('Available'), later(300 + 30 * i))
    expect(smsAttempts).toBe(MAX_ALERT_SEND_ATTEMPTS)
    // The site is taken and frees again much later; the provider is still down.
    await run(site('Reserved'), later(900))
    await run(site('Available'), later(1200))
    expect(smsAttempts).toBe(MAX_ALERT_SEND_ATTEMPTS + 1)
  })

  it('gives a later alert its full attempts after an earlier one went stale', async () => {
    await freeWhileProviderDown() // attempt 1 of the first alert fails; it is held
    await run(site('Reserved'), later(600)) // taken again: the held alert is dropped
    await run(site('Available'), later(900)) // frees again: a new alert, provider still down
    for (let i = 1; i <= 10; i += 1) await run(site('Available'), later(900 + 30 * i))
    expect(smsAttempts).toBe(1 + MAX_ALERT_SEND_ATTEMPTS)
  })

  it('gives a later alert its full attempts after an earlier one was sent on a retry', async () => {
    const nights = (first: string, second: string) =>
      (async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          campsites: {
            '1': {
              campsite_id: '1',
              site: 'A1',
              loop: 'L',
              availabilities: { '2027-01-15T00:00:00Z': first, '2027-01-20T00:00:00Z': second },
            },
          },
        }),
      })) as unknown as typeof fetch
    await run(nights('Reserved', 'Reserved'), start)
    smsWorks = false
    await run(nights('Available', 'Reserved'), later(300)) // attempt 1 fails
    smsWorks = true
    await run(nights('Available', 'Reserved'), later(330)) // sent on the retry
    expect(delivered).toHaveLength(1)
    expect(smsAttempts).toBe(2)
    // Another night frees later, with the provider down again.
    smsWorks = false
    await run(nights('Available', 'Available'), later(700))
    for (let i = 1; i <= 10; i += 1) await run(nights('Available', 'Available'), later(700 + 30 * i))
    expect(smsAttempts).toBe(2 + MAX_ALERT_SEND_ATTEMPTS)
  })

  describe('the record of a send', () => {
    it('a failed record does not block a later send, and becomes the sent record', async () => {
      smsWorks = false
      const first = await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      expect(first).toMatchObject({ sent: 0, failed: 1 })
      smsWorks = true
      const second = await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      expect(second).toMatchObject({ sent: 1, skipped: 0, failed: 0 })
      expect(rows()).toHaveLength(1)
      expect(rows()[0].deliveryStatus).toBe('sent')
    })

    it('a sent record still blocks a repeat', async () => {
      await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      const again = await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      expect(again).toMatchObject({ sent: 0, skipped: 1 })
      expect(smsAttempts).toBe(1)
    })
  })
})
