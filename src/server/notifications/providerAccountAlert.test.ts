/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, type WatchRow } from '../db/schema.js'
import { dispatchMatches } from './notifyDispatcher.js'
import {
  ACCOUNT_ALERT_MIN_INTERVAL_MS,
  __resetProviderAccountAlertForTests,
  setProviderAccountAlert,
} from './providerAccountAlert.js'
import type { WatchMatch } from '../availability/diffEngine.js'

// When a provider rejects OUR account (a key that is no longer valid), every camper's alert
// fails, each is tried once, and the only sign was a log line per alert. The owner is told.
describe('telling the owner when a provider rejects our account', () => {
  let dir: string
  let prevPath: string | undefined
  let smsStatus: number
  let emailStatus: number
  /** The `name` field of Resend's error body; undefined leaves it out. */
  let emailName: string | undefined
  let told: string[]
  let errorLog: jest.SpyInstance
  let clock: number
  const userId = randomUUID()
  const START = Date.parse('2026-12-12T18:00:00Z')

  const watch = { id: 'w1', userId, platform: 'recgov', facilityId: '232447', campgroundName: 'Upper Pines', startDate: '2027-01-01', endDate: '2027-01-31', minNights: 1, siteFilters: null, status: 'active' } as unknown as WatchRow
  let nextSite = 100
  /** A night nobody has been alerted about yet. */
  const fresh = (): WatchMatch[] => {
    nextSite += 1
    return [{ siteId: String(nextSite), siteName: `Site ${nextSite}`, date: '2027-01-15', nights: 1 } as unknown as WatchMatch]
  }

  const send = () =>
    dispatchMatches(getDb(), watch, fresh(), {
      now: () => clock,
      smsDeps: {
        fetchImpl: (async () =>
          smsStatus === 201
            ? { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
            : { ok: false, status: smsStatus, json: async () => ({ code: 20003, message: 'Authenticate', status: smsStatus }) }) as unknown as typeof fetch,
        accountSid: 'ACtest',
        authToken: 'tok',
        fromNumber: '+15559990000',
      },
      emailDeps: {
        apiKey: 're_test',
        from: 'alerts@example.com',
        fetchImpl: (async () =>
          emailStatus === 200
            ? { ok: true, status: 200, json: async () => ({ id: 'em_1' }) }
            : { ok: false, status: emailStatus, json: async () => ({ statusCode: emailStatus, message: 'API key is invalid for camper@example.com', ...(emailName ? { name: emailName } : {}) }) }) as unknown as typeof fetch,
      },
    })
  const logged = () =>
    errorLog.mock.calls
      .map((c) => {
        try {
          return JSON.parse(String(c[0]))
        } catch {
          return {}
        }
      })
      .filter((l) => l.msg === 'notify_provider_rejected_account')

  beforeEach(() => {
    smsStatus = 201
    emailStatus = 200
    emailName = 'validation_error'
    told = []
    clock = START
    __resetProviderAccountAlertForTests()
    setProviderAccountAlert((message) => {
      told.push(message)
    })
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'campscout-acct-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'a.sqlite')
    __resetDbForTests(null)
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 's', email: 'camper@example.com' }).run()
    db.insert(userSettings).values({ userId, phone: '+15551112222', smsEnabled: true, emailEnabled: false, email: 'camper@example.com' }).run()
  })

  afterEach(() => {
    errorLog.mockRestore()
    __resetProviderAccountAlertForTests()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([401, 403])('tells the owner when the text provider answers HTTP %i', async (status) => {
    smsStatus = status
    await send()
    expect(told).toHaveLength(1)
    expect(told[0]).toBe(
      `Twilio is rejecting Camp Scout's account (HTTP ${status}). Text alerts to campers are failing until the key or account is fixed.`,
    )
    expect(logged()).toHaveLength(1)
    expect(logged()[0]).toMatchObject({ scope: 'notify', channel: 'sms', status })
  })

  it('tells the owner when the email provider rejects the account', async () => {
    getDb().update(userSettings).set({ smsEnabled: false, emailEnabled: true }).run()
    emailStatus = 403
    await send()
    expect(told).toEqual([
      "Resend is rejecting Camp Scout's account (HTTP 403). Email alerts to campers are failing until the key or account is fixed.",
    ])
  })

  it.each([400, 404, 422, 429, 500, 503])('says nothing for HTTP %i, which is not about our account', async (status) => {
    smsStatus = status
    await send()
    expect(told).toHaveLength(0)
    expect(logged()).toHaveLength(0)
  })

  it('says nothing when the send works', async () => {
    await send()
    expect(told).toHaveLength(0)
  })

  it('tells the owner once, however many alerts fail, and logs each one', async () => {
    smsStatus = 401
    for (let i = 0; i < 5; i += 1) await send()
    expect(told).toHaveLength(1)
    expect(logged()).toHaveLength(5)
  })

  it('tells the owner again after the quiet period if it is still failing', async () => {
    smsStatus = 401
    await send()
    clock = START + ACCOUNT_ALERT_MIN_INTERVAL_MS - 1
    await send()
    expect(told).toHaveLength(1)
    clock = START + ACCOUNT_ALERT_MIN_INTERVAL_MS
    await send()
    expect(told).toHaveLength(2)
  })

  it('keeps a separate quiet period for each channel', async () => {
    getDb().update(userSettings).set({ emailEnabled: true }).run()
    smsStatus = 401
    emailStatus = 403
    await send()
    expect(told).toHaveLength(2)
    expect(told[0]).toMatch(/^Twilio /)
    expect(told[1]).toMatch(/^Resend /)
  })

  it('puts no phone number or email address in the message', async () => {
    getDb().update(userSettings).set({ emailEnabled: true }).run()
    smsStatus = 401
    emailStatus = 401
    await send()
    for (const message of told) {
      expect(message).not.toMatch(/\+?\d{7,}/)
      expect(message).not.toMatch(/@/)
    }
  })

  it('never lets a broken owner alert stop a camper send or its record', async () => {
    setProviderAccountAlert(() => {
      throw new Error('pushover is down')
    })
    smsStatus = 401
    const result = await send()
    expect(result.failed).toBe(1)
    setProviderAccountAlert(() => Promise.reject(new Error('pushover is down')))
    clock = START + ACCOUNT_ALERT_MIN_INTERVAL_MS
    await expect(send()).resolves.toMatchObject({ failed: 1 })
  })

  // The push to the owner can fail too. The quiet period must not then hide a problem that is
  // still going on: the next failure tries the owner again.
  it.each([
    ['answers that it was not sent', () => Promise.resolve({ ok: false, error: 'HTTP 500' })],
    ['rejects', () => Promise.reject(new Error('pushover is down'))],
    [
      'throws',
      () => {
        throw new Error('pushover is down')
      },
    ],
  ])('tries the owner again on the next failure when the push %s', async (_name, failingPush) => {
    let pushes = 0
    setProviderAccountAlert(() => {
      pushes += 1
      return failingPush()
    })
    smsStatus = 401
    await send()
    await new Promise((r) => setImmediate(r))
    clock = START + 1000
    await send()
    expect(pushes).toBe(2)
  })

  it('keeps the quiet period when the push answers that it was sent', async () => {
    let pushes = 0
    setProviderAccountAlert(() => {
      pushes += 1
      return Promise.resolve({ ok: true, status: 200 })
    })
    smsStatus = 401
    await send()
    await new Promise((r) => setImmediate(r))
    clock = START + 1000
    await send()
    expect(pushes).toBe(1)
  })

  it('does not let a failed push for one channel reopen another channel', async () => {
    getDb().update(userSettings).set({ emailEnabled: true }).run()
    const pushed: string[] = []
    setProviderAccountAlert((message) => {
      pushed.push(message.split(' ')[0])
      return Promise.resolve({ ok: message.startsWith('Resend') })
    })
    smsStatus = 401
    emailStatus = 403
    await send()
    await new Promise((r) => setImmediate(r))
    clock = START + 1000
    await send()
    expect(pushed).toEqual(['Twilio', 'Resend', 'Twilio'])
  })

  // 403 has more than one cause (a key that is not valid, a sending domain that is not verified).
  // The provider's own code goes in the log, not in the push, so the owner can tell which.
  it('logs the provider code for a rejected text', async () => {
    smsStatus = 401
    await send()
    expect(logged()[0]).toMatchObject({ channel: 'sms', status: 401, providerCode: '20003' })
  })

  it('logs the provider error name for a rejected email', async () => {
    getDb().update(userSettings).set({ smsEnabled: false, emailEnabled: true }).run()
    emailStatus = 403
    await send()
    expect(logged()[0]).toMatchObject({ channel: 'email', status: 403, providerCode: 'validation_error' })
  })

  it('logs no provider code when the provider gave none, and never the provider message', async () => {
    getDb().update(userSettings).set({ smsEnabled: false, emailEnabled: true }).run()
    emailStatus = 401
    emailName = undefined
    await send()
    expect(logged()[0]).not.toHaveProperty('providerCode')
    expect(JSON.stringify(logged())).not.toMatch(/API key is invalid|camper@example\.com/)
  })

  it('only logs when no owner alert is set up', async () => {
    setProviderAccountAlert(null)
    smsStatus = 401
    await send()
    expect(told).toHaveLength(0)
    expect(logged()).toHaveLength(1)
  })
})
