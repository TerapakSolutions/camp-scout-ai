/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, type WatchRow } from '../db/schema.js'
import { dispatchMatches } from './notifyDispatcher.js'
import type { WatchMatch } from '../availability/diffEngine.js'

// The real senders report failure in their result and do not throw. This replaces one with a
// sender that does. Before, the throw left the dispatch, and the watcher's whole tick failed: every
// watch after this one in that tick lost its alerts. A send that threw may still have reached the
// provider, so it is now counted as "may have been delivered", the other channels' results are
// kept, and the record is written. It is marked as thrown so it does not pass for a provider error.
jest.mock('./pushoverSender.js', () => ({
  pushoverConfigured: () => true,
  sendPushover: async () => {
    throw new Error('push sender blew up')
  },
}))

describe('dispatchMatches when a sender throws', () => {
  let dir: string
  let prevPath: string | undefined
  const userId = randomUUID()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'campscout-throws-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'd.sqlite')
    __resetDbForTests(null)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 's', email: 'a@b.com' }).run()
    db.insert(userSettings)
      .values({ userId, phone: '+15551112222', smsEnabled: true, email: 'me@example.com', emailEnabled: true })
      .run()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  const watch = () =>
    ({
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
    }) as unknown as WatchRow
  const match: WatchMatch[] = [{ siteId: '100', siteName: 'Site 100', date: '2026-08-10', nights: 1 }]

  function otherChannels() {
    const finished: string[] = []
    const slow = (name: string, response: unknown) =>
      (async () => {
        await new Promise((r) => setTimeout(r, 40))
        finished.push(name)
        return response
      }) as unknown as typeof fetch
    return {
      finished,
      deps: {
        smsDeps: {
          fetchImpl: slow('sms', { ok: true, status: 201, json: async () => ({ sid: 'SM1', status: 'queued' }) }),
          accountSid: 'AC',
          authToken: 't',
          fromNumber: '+15550000000',
        },
        emailDeps: { apiKey: 're_x', fetchImpl: slow('email', { ok: true, status: 200, json: async () => ({ id: 'e' }) }) },
      },
    }
  }

  it('counts the thrown send as a failure that may have been delivered, and keeps the others', async () => {
    const db = getDb()
    const { finished, deps } = otherChannels()

    const result = await dispatchMatches(db, watch(), match, deps)

    expect(finished.sort()).toEqual(['email', 'sms'])
    expect(result).toEqual({
      sent: 2,
      skipped: 0,
      failed: 1,
      unconfirmed: 1,
      worthRetrying: 0,
      errors: ['push: threw: push sender blew up'],
    })
  })

  it('writes the record, and a second dispatch of the same slot sends nothing', async () => {
    const db = getDb()
    await dispatchMatches(db, watch(), match, otherChannels().deps)

    const rows = db.select().from(alertsSent).all()
    expect(rows).toHaveLength(1)
    expect(rows[0].deliveryStatus).toBe('sent')
    expect(rows[0].channel).toBe('sms+email+push')

    const again = otherChannels()
    const second = await dispatchMatches(db, watch(), match, again.deps)

    expect(again.finished).toEqual([])
    expect(second.sent).toBe(0)
    expect(second.skipped).toBe(1)
  })

  it('logs the thrown send as its own event, with the stack', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await dispatchMatches(getDb(), watch(), match, otherChannels().deps)

      const events = logged.mock.calls.map(([line]) => JSON.parse(String(line)))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ scope: 'notify', msg: 'notify_sender_threw', channel: 'push', error: 'push sender blew up' })
      expect(events[0].stack).toContain('Error: push sender blew up')
      expect(events[0].stack).toContain('notifyDispatcherSenderThrows.test')
    } finally {
      logged.mockRestore()
    }
  })

  it('records "may have been delivered" when the thrown send was the only channel', async () => {
    const db = getDb()
    db.update(userSettings).set({ smsEnabled: false, emailEnabled: false }).where(eq(userSettings.userId, userId)).run()

    const result = await dispatchMatches(db, watch(), match, {})

    expect(result).toMatchObject({ sent: 0, failed: 1, unconfirmed: 1, worthRetrying: 0 })
    const rows = db.select().from(alertsSent).all()
    expect(rows).toHaveLength(1)
    expect(rows[0].deliveryStatus).toBe('unconfirmed')
    expect(rows[0].channel).toBe('push')
  })
})
