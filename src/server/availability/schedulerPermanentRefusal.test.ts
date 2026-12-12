/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { MAX_ALERT_SEND_ATTEMPTS, __resetPendingAlertsForTests, pendingAlertCount, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'
import { worthRetryingStatus } from '../notifications/sendTimeout.js'

// A retry helps when the provider was down or busy. It cannot help when the provider says the
// request itself is wrong (a number that is not a phone number, a key that is not valid): the
// same request gets the same answer, and each try is a provider call.
describe('a send the provider refused for good', () => {
  let dir: string
  let prevPath: string | undefined
  let userId: string
  let smsStatus: number | 'unreachable'
  let smsCalls: number
  /** Statuses for the next text sends, in order; when empty, `smsStatus` decides. */
  let smsScript: number[]
  let emailStatus: number
  let emailCalls: number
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

  const run = (fetchImpl: typeof fetch, at: Date, withEmail = false, maxSmsPerTick = 10) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick,
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: {
        smsDeps: {
          fetchImpl: (async () => {
            smsCalls += 1
            const scripted = smsScript.shift()
            if (scripted !== undefined) {
              return { ok: false, status: scripted, json: async () => ({ code: 0, message: 'no', more_info: '', status: scripted }) }
            }
            if (smsStatus === 'unreachable') {
              throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
            }
            if (smsStatus === 201) return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
            // The error body Twilio documents: { code, message, more_info, status }.
            return {
              ok: false,
              status: smsStatus,
              json: async () => ({ code: 21211, message: 'Invalid To number', more_info: 'https://www.twilio.com/docs/errors/21211', status: smsStatus }),
            }
          }) as unknown as typeof fetch,
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
        },
        ...(withEmail
          ? {
              emailDeps: {
                apiKey: 're_test',
                from: 'alerts@example.com',
                fetchImpl: (async () => {
                  emailCalls += 1
                  if (emailStatus === 200) return { ok: true, status: 200, json: async () => ({ id: 'em_1' }) }
                  return { ok: false, status: emailStatus, json: async () => ({ message: 'no' }) }
                }) as unknown as typeof fetch,
              },
            }
          : {}),
      },
    })
  const rows = () => getDb().select().from(alertsSent).all()
  const notRetried = () => logs.filter((l) => l.msg === 'watch_alert_send_not_retried')

  /** The site frees, then ten more ticks pass with it still free. */
  async function freeAndWait(withEmail = false) {
    await run(site('Reserved'), start, withEmail)
    await run(site('Available'), later(300), withEmail)
    for (let i = 1; i <= 10; i += 1) await run(site('Available'), later(300 + 30 * i), withEmail)
  }

  beforeEach(() => {
    smsStatus = 201
    smsCalls = 0
    smsScript = []
    emailStatus = 200
    emailCalls = 0
    logs = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-perm-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'perm.sqlite')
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

  it.each([400, 401, 403, 404, 422])('is tried once when the answer is HTTP %i', async (status) => {
    smsStatus = status
    await freeAndWait()
    expect(smsCalls).toBe(1)
    expect(pendingAlertCount()).toBe(0)
    expect(rows()[0].deliveryStatus).toBe('failed')
    expect(notRetried()).toHaveLength(1)
    expect(notRetried()[0].extra).toMatchObject({ watchId: 'w', reason: 'refused for good' })
  })

  it.each([408, 425, 429, 500, 503])('is still retried when the answer is HTTP %i', async (status) => {
    smsStatus = status
    await freeAndWait()
    expect(smsCalls).toBe(MAX_ALERT_SEND_ATTEMPTS)
    expect(notRetried()).toHaveLength(0)
  })

  it('is still retried when the provider could not be reached', async () => {
    smsStatus = 'unreachable'
    await freeAndWait()
    expect(smsCalls).toBe(MAX_ALERT_SEND_ATTEMPTS)
  })

  it('is retried when another channel might still get through', async () => {
    getDb().update(userSettings).set({ emailEnabled: true, email: 'camper@example.com' }).run()
    smsStatus = 400 // the number is bad for good
    emailStatus = 503 // the email provider is only down
    await run(site('Reserved'), start, true)
    await run(site('Available'), later(300), true)
    expect(pendingAlertCount()).toBe(1)
    emailStatus = 200
    await run(site('Available'), later(330), true)
    expect(emailCalls).toBe(2)
    expect(rows()[0].deliveryStatus).toBe('sent')
    expect(pendingAlertCount()).toBe(0)
  })

  it('is tried once when every channel refused for good', async () => {
    getDb().update(userSettings).set({ emailEnabled: true, email: 'camper@example.com' }).run()
    smsStatus = 400
    emailStatus = 422
    await freeAndWait(true)
    expect(smsCalls).toBe(1)
    expect(emailCalls).toBe(1)
  })

  it('gets one more try if the night frees again later', async () => {
    smsStatus = 400
    await freeAndWait()
    await run(site('Reserved'), later(900))
    await run(site('Available'), later(1200))
    expect(smsCalls).toBe(2)
  })

  it('ends a held copy of the same alert too', async () => {
    smsStatus = 503
    await run(site('Reserved'), start)
    await run(site('Available'), later(300)) // the provider is down: attempt 1, held
    await run(site('Reserved'), later(600), false, 0) // taken; no room to send, so it stays held
    // It frees again. The held retry gets 503 and is held again; the send for the fresh find is
    // refused for good.
    smsScript = [503, 400]
    await run(site('Available'), later(900))
    expect(smsCalls).toBe(3)
    expect(pendingAlertCount()).toBe(0)
    for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(900 + 30 * i))
    expect(smsCalls).toBe(3)
  })

  it('reads the status rule directly', () => {
    expect([undefined, 400, 401, 403, 404, 408, 422, 425, 429, 499, 500, 503].map(worthRetryingStatus)).toEqual([
      true, false, false, false, false, true, false, true, true, false, true, true,
    ])
  })
})
