/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, type WatchRow } from '../db/schema.js'
import { dispatchMatches } from './notifyDispatcher.js'
import { __resetProviderAccountAlertForTests, setProviderAccountAlert } from './providerAccountAlert.js'
import type { WatchMatch } from '../availability/diffEngine.js'

// The SMS sender throws here, and what it throws is not an Error: it is a string that names the
// camper's phone number and email address.
jest.mock('./twilioSmsSender.js', () => ({
  ...jest.requireActual('./twilioSmsSender.js'),
  twilioConfigured: () => true,
  sendSms: async () => {
    // eslint-disable-next-line no-throw-literal
    throw 'could not text +1 (555) 111-2222 for me@example.com'
  },
}))

describe('dispatchMatches when the SMS sender throws something that is not an Error', () => {
  let dir: string
  let prevPath: string | undefined
  const prevPush = { a: process.env.PUSHOVER_APP_TOKEN, u: process.env.PUSHOVER_USER_KEY }
  const userId = randomUUID()
  const watch = {
    id: 'w1',
    userId,
    platform: 'recgov',
    facilityId: '232447',
    campgroundName: 'Upper Pines',
    startDate: '2026-08-01',
    endDate: '2026-08-31',
    minNights: 1,
    siteFilters: null,
    status: 'active',
  } as unknown as WatchRow
  const match: WatchMatch[] = [{ siteId: '100', siteName: 'Site 100', date: '2026-08-10', nights: 1 }]
  let logged: jest.SpyInstance
  let ownerAlerts: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'campscout-smsthrows-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'd.sqlite')
    delete process.env.PUSHOVER_APP_TOKEN
    delete process.env.PUSHOVER_USER_KEY
    __resetDbForTests(null)
    __resetProviderAccountAlertForTests()
    ownerAlerts = 0
    setProviderAccountAlert(async () => {
      ownerAlerts += 1
      return { ok: true }
    })
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 's', email: 'a@b.com' }).run()
    db.insert(userSettings)
      .values({ userId, phone: '+15551112222', smsEnabled: true, email: 'me@example.com', emailEnabled: true })
      .run()
    logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    __resetProviderAccountAlertForTests()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    if (prevPush.a !== undefined) process.env.PUSHOVER_APP_TOKEN = prevPush.a
    if (prevPush.u !== undefined) process.env.PUSHOVER_USER_KEY = prevPush.u
    rmSync(dir, { recursive: true, force: true })
  })

  const emailOk = {
    apiKey: 're_x',
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ id: 'e' }) })) as unknown as typeof fetch,
  }

  it('keeps the email, counts the SMS as "may have been delivered", and writes the record', async () => {
    const db = getDb()

    const result = await dispatchMatches(db, watch, match, { emailDeps: emailOk })

    expect(result).toMatchObject({ sent: 1, failed: 1, unconfirmed: 1, worthRetrying: 0 })
    const rows = db.select().from(alertsSent).all()
    expect(rows).toHaveLength(1)
    expect(rows[0].channel).toBe('sms+email')
    expect(rows[0].deliveryStatus).toBe('sent')
  })

  it('keeps the phone number and the email address out of the result and the log', async () => {
    const result = await dispatchMatches(getDb(), watch, match, { emailDeps: emailOk })

    expect(result.errors).toEqual(['sms: threw: could not text [phone] for [email]'])
    const lines = logged.mock.calls.map(([line]) => String(line))
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toEqual({
      scope: 'notify',
      msg: 'notify_sender_threw',
      channel: 'sms',
      error: 'could not text [phone] for [email]',
    })
    expect(lines[0]).not.toContain('555')
    expect(lines[0]).not.toContain('me@example.com')
  })

  it('does not raise a "provider rejected the account" alert for it', async () => {
    await dispatchMatches(getDb(), watch, match, { emailDeps: emailOk })

    expect(ownerAlerts).toBe(0)
  })
})
