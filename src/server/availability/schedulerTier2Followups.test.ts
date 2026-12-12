/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { dispatchMatches } from '../notifications/notifyDispatcher.js'
import { __resetPendingAlertsForTests, pendingAlertCount, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// Cases a review of the retry change found untested.
describe('retrying alerts: cases found in review', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let smsCalls: number
  let smsWorks: boolean
  let delivered: string[]
  const start = new Date('2026-12-11T18:00:00Z')
  const later = (seconds: number) => new Date(start.getTime() + seconds * 1000)

  /** One site with two nights; `open` lists the nights that are free. */
  const nights = (open: string[]) =>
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
            availabilities: Object.fromEntries(
              ['2027-01-15', '2027-01-20'].map((n) => [`${n}T00:00:00Z`, open.includes(n) ? 'Available' : 'Reserved']),
            ),
          },
        },
      }),
    })) as unknown as typeof fetch

  const smsDeps = () => ({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      smsCalls += 1
      if (!smsWorks) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ code: 20503, message: 'Service unavailable', more_info: 'https://www.twilio.com/docs/errors/20503', status: 503 }),
        }
      }
      delivered.push(decodeURIComponent(String(init.body).replace(/\+/g, ' ')))
      return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
    }) as unknown as typeof fetch,
    accountSid: 'ACtest',
    authToken: 'tok',
    fromNumber: '+15559990000',
  })
  const emailDeps = () => ({
    apiKey: 're_test',
    from: 'alerts@example.com',
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ id: 'em_1' }) })) as unknown as typeof fetch,
  })
  const run = (fetchImpl: typeof fetch, at: Date, maxSmsPerTick = 10) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick,
      dispatchDeps: { smsDeps: smsDeps() },
    })
  const rows = () => getDb().select().from(alertsSent).all()
  const watchRow = () => getDb().select().from(watches).get()!
  const match = (date: string) => ({ siteId: '1', siteName: 'A1', loop: 'L', date, nights: 1 })

  beforeEach(() => {
    smsCalls = 0
    smsWorks = true
    delivered = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-t2-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 't2.sqlite')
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

  it('giving up on one held alert keeps the watch\'s other held alert', async () => {
    const both = ['2027-01-15', '2027-01-20']
    await run(nights([]), start)
    smsWorks = false
    await run(nights(both), later(300)) // both nights in one text: attempt 1 for each, both held
    expect(smsCalls).toBe(1)
    await run(nights(['2027-01-20']), later(600), 0) // the 15th is taken; no room to send, both stay held
    // The 15th frees again. The held pair is retried (attempt 2 for each). Then the 15th is found
    // again and sent on its own: attempt 3, so the watcher gives up on the 15th only.
    await run(nights(both), later(900))
    expect(smsCalls).toBe(3)
    expect(pendingAlertCount()).toBe(1)
    // The 20th still has one attempt, and gets it.
    smsWorks = true
    await run(nights(both), later(930))
    expect(smsCalls).toBe(4)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('2027-01-20')
    expect(pendingAlertCount()).toBe(0)
  })

  describe('the record of a send', () => {
    it('an alert recorded when no alert method was set up is not sent later', async () => {
      getDb().update(userSettings).set({ smsEnabled: false }).run()
      const first = await dispatchMatches(getDb(), watchRow(), [match('2027-01-15')], { smsDeps: smsDeps() })
      expect(first).toMatchObject({ sent: 0, failed: 0 })
      expect(rows()[0].deliveryStatus).toBe('skipped')
      getDb().update(userSettings).set({ smsEnabled: true }).run()
      const second = await dispatchMatches(getDb(), watchRow(), [match('2027-01-15')], { smsDeps: smsDeps() })
      expect(second).toMatchObject({ sent: 0, skipped: 1 })
      expect(smsCalls).toBe(0)
      expect(rows()[0].deliveryStatus).toBe('skipped')
    })

    it('a failed record that is sent later shows the channels and text of the send that worked', async () => {
      smsWorks = false
      await dispatchMatches(getDb(), watchRow(), [match('2027-01-15')], { smsDeps: smsDeps() })
      const before = rows()[0]
      expect(before).toMatchObject({ deliveryStatus: 'failed', channel: 'sms' })
      // Email is turned on, and the retry covers a second night too, so the text differs.
      getDb().update(userSettings).set({ emailEnabled: true, email: 'camper@example.com' }).run()
      smsWorks = true
      await dispatchMatches(getDb(), watchRow(), [match('2027-01-15'), match('2027-01-20')], {
        smsDeps: smsDeps(),
        emailDeps: emailDeps(),
      })
      const after = rows().find((r) => r.date === '2027-01-15')!
      expect(after.id).toBe(before.id)
      expect(after).toMatchObject({ deliveryStatus: 'sent', channel: 'sms+email' })
      expect(after.messageBody).toMatch(/2 openings/)
      expect(after.messageBody).not.toBe(before.messageBody)
    })
  })
})
