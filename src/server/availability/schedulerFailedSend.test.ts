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
  let smsTimesOut: boolean
  /** What the next text sends do, in order; when empty, the flags above decide. */
  let smsScript: Array<'ok' | 'refuse' | 'timeout' | 'reset' | 'unreachable'>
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
        const next = smsScript.shift() ?? (smsTimesOut ? 'timeout' : smsWorks ? 'ok' : 'refuse')
        // What Node's fetch throws when the connection drops after the request was written, and
        // when nothing is listening: TypeError('fetch failed') with the socket error as its cause.
        if (next === 'reset') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
        if (next === 'unreachable') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
        if (next === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
        // The error body Twilio documents for a failed request: { code, message, more_info, status }.
        if (next === 'refuse') {
          return {
            ok: false,
            status: 503,
            json: async () => ({
              code: 20503,
              message: 'Service unavailable',
              more_info: 'https://www.twilio.com/docs/errors/20503',
              status: 503,
            }),
          }
        }
        delivered.push(decodeURIComponent(String(init.body).replace(/\+/g, ' ')))
        return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }
      }) as unknown as typeof fetch,
      accountSid: 'ACtest',
      authToken: 'tok',
      fromNumber: '+15559990000',
    },
  })
  const run = (fetchImpl: typeof fetch, at: Date, maxSmsPerTick = 10) =>
    runOneTick(getDb(), {
      now: () => at,
      fetchImpl,
      fetchSpacingMs: 0,
      defaultPollIntervalSeconds: 300,
      maxSmsPerTick,
      logger: (msg, extra) => logs.push({ msg, extra }),
      dispatchDeps: dispatchDeps(),
    })
  const rows = () => getDb().select().from(alertsSent).all()
  const watchRow = () => getDb().select().from(watches).get()!
  const match = { siteId: '1', siteName: 'A1', loop: 'L', date: '2027-01-15', nights: 1 }

  beforeEach(() => {
    smsAttempts = 0
    smsWorks = true
    smsTimesOut = false
    smsScript = []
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

  // The attempts belong to each alert. A watch can have several alerts fail in one tick (one per
  // month it covers, or a retry alongside a new one); they must not use up each other's attempts.
  describe('several failed alerts for one watch', () => {
    /** One site; `open` lists the nights that are free. Each call answers for the month asked. */
    const nights = (open: string[]) =>
      (async (url: string) => {
        const month = decodeURIComponent(String(url)).match(/start_date=(\d{4}-\d{2})/)![1]
        const all = ['2027-01-15', '2027-01-20', '2027-02-15', '2027-03-15'].filter((n) => n.startsWith(month))
        return {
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
                  all.map((n) => [`${n}T00:00:00Z`, open.includes(n) ? 'Available' : 'Reserved']),
                ),
              },
            },
          }),
        }
      }) as unknown as typeof fetch
    const widen = () => getDb().update(watches).set({ endDate: '2027-03-31' }).run()
    const gaveUp = () => logs.filter((l) => l.msg === 'watch_alert_send_gave_up')

    it('gives each month its full attempts when three months fail in one tick', async () => {
      widen()
      const open = ['2027-01-15', '2027-02-15', '2027-03-15']
      await run(nights([]), start)
      smsWorks = false
      await run(nights(open), later(300)) // three sends, one per month: attempt 1 for each
      expect(smsAttempts).toBe(3)
      expect(pendingAlertCount()).toBe(1)
      expect(gaveUp()).toHaveLength(0)
      for (let i = 1; i <= 10; i += 1) await run(nights(open), later(300 + 30 * i))
      // Held together, so one send per tick: attempts 2 and 3 for all three. Then it stops.
      expect(smsAttempts).toBe(3 + (MAX_ALERT_SEND_ATTEMPTS - 1))
      expect(pendingAlertCount()).toBe(0)
      expect(rows()).toHaveLength(3)
    })

    it('sends all three months in one text when the provider comes back', async () => {
      widen()
      const open = ['2027-01-15', '2027-02-15', '2027-03-15']
      await run(nights([]), start)
      smsWorks = false
      await run(nights(open), later(300))
      smsWorks = true
      await run(nights(open), later(330))
      expect(delivered).toHaveLength(1)
      expect(delivered[0]).toMatch(/3 openings/)
      expect(rows().map((r) => r.deliveryStatus)).toEqual(['sent', 'sent', 'sent'])
    })

    it('counts a retry and a new alert in the same tick separately', async () => {
      await run(nights([]), start)
      smsWorks = false
      await run(nights(['2027-01-15']), later(300)) // the 15th: attempt 1
      expect(smsAttempts).toBe(1)
      // Next poll: the 20th frees too. The 15th is retried (attempt 2); the 20th is new (attempt 1).
      await run(nights(['2027-01-15', '2027-01-20']), later(600))
      expect(smsAttempts).toBe(3)
      await run(nights(['2027-01-15', '2027-01-20']), later(630)) // 15th: attempt 3; 20th: attempt 2
      expect(smsAttempts).toBe(4)
      expect(pendingAlertCount()).toBe(1) // the 20th still has one attempt left
      await run(nights(['2027-01-15', '2027-01-20']), later(660)) // 20th: attempt 3
      expect(smsAttempts).toBe(5)
      for (let i = 1; i <= 5; i += 1) await run(nights(['2027-01-15', '2027-01-20']), later(660 + 30 * i))
      expect(smsAttempts).toBe(5)
      expect(pendingAlertCount()).toBe(0)
    })
  })

  // An alert can be held and found again in the same tick: it was held, the night was taken and
  // freed again, and the watcher could not send in between. Both sends count for the one alert.
  describe('an alert that is retried and found again in one tick', () => {
    it('stops at the limit when it had already failed once', async () => {
      await freeWhileProviderDown() // attempt 1, held
      await run(site('Reserved'), later(600), 0) // taken; no room to send, so it stays held
      await run(site('Available'), later(900)) // retried (attempt 2) and found again (attempt 3)
      expect(smsAttempts).toBe(3)
      expect(pendingAlertCount()).toBe(0)
      for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(900 + 30 * i))
      expect(smsAttempts).toBe(MAX_ALERT_SEND_ATTEMPTS)
    })

    it('stops at the limit when it had been held without a failed send', async () => {
      await run(site('Reserved'), start)
      await run(site('Available'), later(300), 0) // found with no room to send: held, no attempt yet
      await run(site('Reserved'), later(600), 0)
      smsWorks = false
      await run(site('Available'), later(900)) // retried (attempt 1) and found again (attempt 2)
      expect(smsAttempts).toBe(2)
      for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(900 + 30 * i))
      expect(smsAttempts).toBe(MAX_ALERT_SEND_ATTEMPTS)
    })
  })

  // A send can fail on our side after the provider accepted it: the request timed out, or the
  // connection dropped. Sending again could alert the camper twice, so only a send the provider
  // REFUSED, or one that never left, is retried.
  describe('a send that may have been delivered', () => {
    it('is not retried when the send timed out', async () => {
      await run(site('Reserved'), start)
      smsTimesOut = true
      await run(site('Available'), later(300))
      expect(smsAttempts).toBe(1)
      expect(pendingAlertCount()).toBe(0)
      for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(300 + 30 * i))
      expect(smsAttempts).toBe(1)
      expect(logs.filter((l) => l.msg === 'watch_alert_send_not_retried')).toHaveLength(1)
    })

    it('is not retried when the connection dropped after the request was sent', async () => {
      await run(site('Reserved'), start)
      smsScript = ['reset']
      await run(site('Available'), later(300))
      for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(300 + 30 * i))
      expect(smsAttempts).toBe(1)
      expect(pendingAlertCount()).toBe(0)
    })

    it('is retried when the provider could not be reached at all', async () => {
      await run(site('Reserved'), start)
      smsScript = ['unreachable']
      await run(site('Available'), later(300))
      expect(pendingAlertCount()).toBe(1)
      await run(site('Available'), later(330))
      expect(smsAttempts).toBe(2)
      expect(delivered).toHaveLength(1)
    })

    it('is recorded as unconfirmed, and that record blocks a later send for the same night', async () => {
      await run(site('Reserved'), start)
      smsScript = ['timeout']
      await run(site('Available'), later(300))
      expect(rows()).toHaveLength(1)
      expect(rows()[0].deliveryStatus).toBe('unconfirmed')
      // The night is taken and frees again. The camper may already have the text.
      await run(site('Reserved'), later(600))
      await run(site('Available'), later(900))
      expect(smsAttempts).toBe(1)
      expect(rows()[0].deliveryStatus).toBe('unconfirmed')
    })

    it('ends a held copy of the same alert too', async () => {
      await freeWhileProviderDown() // attempt 1 is refused; the alert is held
      await run(site('Reserved'), later(600), 0) // taken; no room to send, so it stays held
      // It frees again. The held retry is refused; the send for the fresh find times out.
      smsScript = ['refuse', 'timeout']
      smsWorks = true
      await run(site('Available'), later(900))
      expect(smsAttempts).toBe(3)
      expect(pendingAlertCount()).toBe(0)
      for (let i = 1; i <= 5; i += 1) await run(site('Available'), later(900 + 30 * i))
      expect(smsAttempts).toBe(3)
      expect(delivered).toEqual([])
    })

    describe('with a second channel', () => {
      let emailScript: Array<'ok' | 'refuse' | 'timeout'>
      let emails: number
      let pushScript: Array<'ok' | 'stalled-body' | 'timeout'>
      let pushes: number
      const withChannels = (fetchImpl: typeof fetch, at: Date, push = false) =>
        runOneTick(getDb(), {
          now: () => at,
          fetchImpl,
          fetchSpacingMs: 0,
          defaultPollIntervalSeconds: 300,
          logger: (msg, extra) => logs.push({ msg, extra }),
          dispatchDeps: {
            ...dispatchDeps(),
            emailDeps: {
              apiKey: 're_test',
              from: 'alerts@example.com',
              fetchImpl: (async () => {
                emails += 1
                const next = emailScript.shift() ?? 'ok'
                if (next === 'timeout') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
                if (next === 'refuse') return { ok: false, status: 422, json: async () => ({ message: 'invalid' }) }
                return { ok: true, status: 200, json: async () => ({ id: 'em_1' }) }
              }) as unknown as typeof fetch,
            },
            ...(push
              ? {
                  pushoverDeps: {
                    appToken: 'app',
                    userKey: 'user',
                    fetchImpl: (async () => {
                      pushes += 1
                      const next = pushScript.shift() ?? 'ok'
                      if (next === 'timeout') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
                      // Pushover answered 200 (it has the message) and the body never arrived.
                      if (next === 'stalled-body') {
                        return { ok: true, status: 200, json: async () => Promise.reject(new Error('aborted')) }
                      }
                      return { ok: true, status: 200, json: async () => ({ status: 1 }) }
                    }) as unknown as typeof fetch,
                  },
                }
              : {}),
          },
        })

      beforeEach(() => {
        emailScript = []
        emails = 0
        pushScript = []
        pushes = 0
        getDb().update(userSettings).set({ emailEnabled: true, email: 'camper@example.com' }).run()
      })

      it('is not retried when one channel got through', async () => {
        await withChannels(site('Reserved'), start)
        smsWorks = false
        await withChannels(site('Available'), later(300)) // the text is refused, the email is sent
        expect(emails).toBe(1)
        expect(smsAttempts).toBe(1)
        expect(pendingAlertCount()).toBe(0)
        for (let i = 1; i <= 5; i += 1) await withChannels(site('Available'), later(300 + 30 * i))
        expect(emails).toBe(1)
        expect(smsAttempts).toBe(1)
      })

      it('is not retried when one channel was refused and the other timed out', async () => {
        await withChannels(site('Reserved'), start)
        smsWorks = false
        emailScript = ['timeout']
        await withChannels(site('Available'), later(300))
        for (let i = 1; i <= 5; i += 1) await withChannels(site('Available'), later(300 + 30 * i))
        expect(smsAttempts).toBe(1)
        expect(emails).toBe(1)
        expect(rows()[0].deliveryStatus).toBe('unconfirmed')
      })

      it('is retried when both channels were refused', async () => {
        await withChannels(site('Reserved'), start)
        smsWorks = false
        emailScript = ['refuse']
        await withChannels(site('Available'), later(300))
        expect(rows()[0].deliveryStatus).toBe('failed')
        expect(pendingAlertCount()).toBe(1)
        smsWorks = true
        await withChannels(site('Available'), later(330))
        expect(delivered).toHaveLength(1)
        expect(emails).toBe(2)
      })

      it('is not retried when a push was accepted and its reply never arrived', async () => {
        getDb().update(userSettings).set({ smsEnabled: false, emailEnabled: false }).run()
        await withChannels(site('Reserved'), start, true)
        pushScript = ['stalled-body']
        await withChannels(site('Available'), later(300), true)
        for (let i = 1; i <= 5; i += 1) await withChannels(site('Available'), later(300 + 30 * i), true)
        expect(pushes).toBe(1)
        expect(rows()[0].deliveryStatus).toBe('unconfirmed')
      })

      it('is not retried when a push timed out', async () => {
        getDb().update(userSettings).set({ smsEnabled: false, emailEnabled: false }).run()
        await withChannels(site('Reserved'), start, true)
        pushScript = ['timeout']
        await withChannels(site('Available'), later(300), true)
        for (let i = 1; i <= 5; i += 1) await withChannels(site('Available'), later(300 + 30 * i), true)
        expect(pushes).toBe(1)
      })
    })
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

    it('the record carries the time of the send that got through', async () => {
      smsWorks = false
      await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      getDb().update(alertsSent).set({ sentAt: '2026-01-01T00:00:00.000Z' }).run()
      smsWorks = true
      await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      expect(rows()[0].sentAt > '2026-12-01').toBe(true)
    })

    it('a sent record still blocks a repeat', async () => {
      await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      const again = await dispatchMatches(getDb(), watchRow(), [match], dispatchDeps())
      expect(again).toMatchObject({ sent: 0, skipped: 1 })
      expect(smsAttempts).toBe(1)
    })
  })
})
