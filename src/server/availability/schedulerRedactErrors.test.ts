/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users, userSettings, watches } from '../db/schema.js'
import { runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

const PHONE = '+15550001111'
const EMAIL = 'camper@example.com'

// Recreation.gov availability with one freshly freed site, so the tick dispatches an alert.
function fakeRecGovFetch() {
  return (async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      campsites: {
        '1': {
          campsite_id: '1',
          site: 'B-012',
          loop: 'Loop B',
          availabilities: { '2026-08-10T00:00:00Z': 'Available' },
        },
      },
    }),
  })) as unknown as typeof fetch
}

function providerError(status: number, body: unknown): typeof fetch {
  return (async () => ({ ok: false, status, json: async () => body })) as unknown as typeof fetch
}

// Twilio REST error body for error 21211 (invalid 'To'): the message names the recipient.
const twilio21211 = {
  code: 21211,
  message: `The 'To' number ${PHONE} is not a valid phone number.`,
  more_info: 'https://www.twilio.com/docs/errors/21211',
  status: 400,
}

// Resend 403 while the account is in testing mode: the message names the account address.
const resendTestingOnly = {
  statusCode: 403,
  name: 'validation_error',
  message:
    `You can only send testing emails to your own email address (${EMAIL}). To send emails to ` +
    'other recipients, please verify a domain at resend.com/domains, and change the `from` ' +
    'address to an email using this domain.',
}

// Pushover 400 for a bad user key.
const pushoverBadUser = {
  user: 'invalid',
  errors: ['user identifier is not a valid user, group, or subscribed user key'],
  status: 0,
  request: '5042853c-402d-4a18-abcb-168734a801de',
}

describe('watch_alerts_failed log redacts recipient contact details', () => {
  let dir: string
  let prevPath: string | undefined

  beforeEach(() => {
    // A refusal recorded by one test must not pause the next.
    __resetProviderRefusalForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-sched-redact-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'sched.sqlite')
    __resetDbForTests(null)

    const db = getDb()
    const userId = randomUUID()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: EMAIL }).run()
    db.insert(userSettings)
      .values({ userId, phone: PHONE, smsEnabled: true, email: EMAIL, emailEnabled: true })
      .run()
    db.insert(watches)
      .values({
        id: 'w1',
        userId,
        platform: 'recgov',
        facilityId: '232447',
        campgroundName: 'Upper Pines',
        startDate: '2026-08-01',
        endDate: '2026-08-31',
        minNights: 1,
        status: 'active',
      })
      .run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('logs each channel failure without the phone number or email address', async () => {
    const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = []

    await runOneTick(getDb(), {
      now: () => new Date('2026-07-20T12:00:00Z'),
      fetchSpacingMs: 0,
      fetchImpl: fakeRecGovFetch(),
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: {
        smsDeps: {
          fetchImpl: providerError(400, twilio21211),
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
        },
        emailDeps: { fetchImpl: providerError(403, resendTestingOnly), apiKey: 're_x' },
        pushoverDeps: { fetchImpl: providerError(400, pushoverBadUser), appToken: 'a', userKey: 'u' },
      },
    })

    const failed = logs.find((l) => l.msg === 'watch_alerts_failed')
    expect(failed).toBeDefined()
    expect(failed?.extra).toMatchObject({ watchId: 'w1', failed: 3 })

    const logged = JSON.stringify(logs)
    expect(logged).not.toContain(PHONE)
    expect(logged).not.toContain('5550001111')
    expect(logged).not.toContain(EMAIL)

    // The useful part of each message survives.
    expect(failed?.extra?.errors).toEqual([
      "sms (HTTP 400, code 21211): The 'To' number [phone] is not a valid phone number.",
      expect.stringMatching(/^email \(HTTP 403\): You can only send testing emails to your own email address \(\[email\]\)\. .*resend\.com\/domains/),
      'push (HTTP 400): user identifier is not a valid user, group, or subscribed user key',
    ])
  })
})
