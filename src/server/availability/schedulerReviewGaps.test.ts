/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, watches } from '../db/schema.js'
import { __resetPendingAlertsForTests, pendingAlertCount, runOneTick } from './scheduler.js'
import { __resetProviderRefusalForTests } from './providerRefusal.js'

// Cases the reviews of #99 and #102 found no test for. The code was right in each; these keep it so.
describe('held alerts and alert records: cases the reviews found untested', () => {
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

  /** What the booking site says for night 2027-01-15, per site name. */
  const sites = (states: Record<string, string>) =>
    (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        campsites: Object.fromEntries(
          Object.entries(states).map(([name, state], i) => [
            String(i + 1),
            { campsite_id: String(i + 1), site: name, loop: 'L', availabilities: { '2027-01-15T00:00:00Z': state } },
          ]),
        ),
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
  const row = (siteName: string) => rows().find((r) => r.siteName === siteName)

  beforeEach(() => {
    smsStatus = 201
    smsCalls = 0
    smsScript = []
    emailStatus = 200
    emailCalls = 0
    logs = []
    __resetProviderRefusalForTests()
    __resetPendingAlertsForTests()
    dir = mkdtempSync(join(tmpdir(), 'campscout-gaps-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'gaps.sqlite')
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

  // Ending one alert must not end the watch's other held alerts.
  it('keeps a held alert when another alert of the same watch ends', async () => {
    smsStatus = 503
    await run(sites({ A1: 'Reserved', B2: 'Reserved' }), start)
    await run(sites({ A1: 'Available', B2: 'Reserved' }), later(300)) // A1: attempt 1, held
    expect(pendingAlertCount()).toBe(1)
    // B2 frees. The held A1 gets 503 again and stays held; B2's send is refused for good and ends.
    smsScript = [503, 400]
    await run(sites({ A1: 'Available', B2: 'Available' }), later(600))
    expect(smsCalls).toBe(3)
    expect(row('B2')?.deliveryStatus).toBe('failed')
    expect(pendingAlertCount()).toBe(1)
    // A1 still has a try left, and it gets through.
    smsStatus = 201
    await run(sites({ A1: 'Available', B2: 'Available' }), later(630))
    expect(smsCalls).toBe(4)
    expect(row('A1')?.deliveryStatus).toBe('sent')
    expect(pendingAlertCount()).toBe(0)
  })

  // A failed record is updated in place when the night is sent again. It must then describe the
  // send that reached the camper: its channels and its text, not the failed one's.
  it('rewrites a failed record with the channels and text of the send that got through', async () => {
    smsStatus = 400
    await run(sites({ A1: 'Reserved', B2: 'Reserved' }), start)
    await run(sites({ A1: 'Available', B2: 'Reserved' }), later(300))
    const failed = row('A1')
    expect(failed).toMatchObject({ deliveryStatus: 'failed', channel: 'sms' })

    getDb().update(userSettings).set({ emailEnabled: true, email: 'camper@example.com' }).run()
    smsStatus = 201
    await run(sites({ A1: 'Reserved', B2: 'Reserved' }), later(600), true)
    await run(sites({ A1: 'Available', B2: 'Available' }), later(900), true)

    expect(rows()).toHaveLength(2)
    const sent = row('A1')
    expect(sent?.id).toBe(failed?.id)
    expect(sent).toMatchObject({ deliveryStatus: 'sent', channel: 'sms+email' })
    // One message covered both sites, so both records carry that message.
    expect(sent?.messageBody).toBe(row('B2')?.messageBody)
    expect(sent?.messageBody).not.toBe(failed?.messageBody)
  })
})
