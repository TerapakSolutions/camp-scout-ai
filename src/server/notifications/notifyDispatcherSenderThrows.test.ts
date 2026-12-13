/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, type WatchRow } from '../db/schema.js'
import { dispatchMatches } from './notifyDispatcher.js'
import type { WatchMatch } from '../availability/diffEngine.js'

// The real senders report failure in their result and do not throw. This replaces one with a
// sender that does, to pin what the dispatcher does if that ever changes.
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
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 's', email: 'a@b.com' }).run()
    db.insert(userSettings)
      .values({ userId, phone: '+15551112222', smsEnabled: true, email: 'me@example.com', emailEnabled: true })
      .run()
  })

  afterEach(() => {
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('fails the dispatch, but only after the other sends have finished', async () => {
    const finished: string[] = []
    const slow = (name: string, response: unknown) =>
      (async () => {
        await new Promise((r) => setTimeout(r, 40))
        finished.push(name)
        return response
      }) as unknown as typeof fetch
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
    const db = getDb()

    await expect(
      dispatchMatches(db, watch, match, {
        smsDeps: {
          fetchImpl: slow('sms', { ok: true, status: 201, json: async () => ({ sid: 'SM1', status: 'queued' }) }),
          accountSid: 'AC',
          authToken: 't',
          fromNumber: '+15550000000',
        },
        emailDeps: { apiKey: 're_x', fetchImpl: slow('email', { ok: true, status: 200, json: async () => ({ id: 'e' }) }) },
      }),
    ).rejects.toThrow('push sender blew up')

    expect(finished.sort()).toEqual(['email', 'sms'])
    // As before this change: a dispatch that throws writes no record.
    expect(db.select().from(alertsSent).all()).toHaveLength(0)
  })
})
