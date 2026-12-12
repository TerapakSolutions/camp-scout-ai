/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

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

// A provider that never answers. Like real fetch it rejects only when its AbortSignal fires,
// so with no signal (origin/main) the send — and the whole tick — never completes.
function hangingFetch(): typeof fetch {
  return ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal
      signal?.addEventListener('abort', () => reject(signal.reason))
    })) as unknown as typeof fetch
}

describe('watch tick with a hung notification provider', () => {
  let dir: string
  let prevPath: string | undefined

  beforeEach(() => {
    // A refusal recorded by one test must not pause the next.
    __resetProviderRefusalForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-sched-timeout-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'sched.sqlite')
    __resetDbForTests(null)

    const db = getDb()
    const userId = randomUUID()
    db.insert(users).values({ id: userId, googleSub: 'sub-1', email: 'camper@example.com' }).run()
    db.insert(userSettings)
      .values({ userId, phone: '+15550001111', smsEnabled: true, email: 'camper@example.com', emailEnabled: true })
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

  it('finishes the tick, records the alert as unconfirmed, and logs the failure', async () => {
    const db = getDb()
    const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = []

    const summary = await runOneTick(db, {
      now: () => new Date('2026-07-20T12:00:00Z'),
      fetchSpacingMs: 0,
      fetchImpl: fakeRecGovFetch(),
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: {
        smsDeps: {
          fetchImpl: hangingFetch(),
          accountSid: 'ACtest',
          authToken: 'tok',
          fromNumber: '+15559990000',
          timeoutMs: 50,
        },
        emailDeps: { fetchImpl: hangingFetch(), apiKey: 're_x', timeoutMs: 50 },
        pushoverDeps: { fetchImpl: hangingFetch(), appToken: 'a', userKey: 'u', timeoutMs: 50 },
      },
    })

    expect(summary.watchesPolled).toBe(1)
    expect(summary.alertsSent).toBe(0)

    const rows = db.select().from(alertsSent).all()
    expect(rows).toHaveLength(1)
    // A send that timed out may have been accepted by the provider, so it is recorded as
    // unconfirmed (which blocks a repeat), not as failed (which allows one).
    expect(rows[0].deliveryStatus).toBe('unconfirmed')

    const failed = logs.find((l) => l.msg === 'watch_alerts_failed')
    expect(failed).toBeDefined()
    expect(failed?.extra).toMatchObject({ watchId: 'w1', failed: 3 })
    expect(failed?.extra?.errors).toEqual(
      expect.arrayContaining([
        'sms: Twilio request timed out after 50ms',
        'email: Email request timed out after 50ms',
        'push: Pushover request timed out after 50ms',
      ]),
    )
  }, 3000)
})
