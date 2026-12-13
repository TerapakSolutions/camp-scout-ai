/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { getDb, __resetDbForTests } from '../db/index.js'
import { alertsSent, users, userSettings, type WatchRow } from '../db/schema.js'
import { dispatchMatches } from './notifyDispatcher.js'
import { __resetProviderAccountAlertForTests } from './providerAccountAlert.js'
import type { WatchMatch } from '../availability/diffEngine.js'

// An alert goes to up to three channels. They were sent one after another, so a slow or dead
// provider delayed the others: with a 12 s bound per send, the last channel could start 24 s late
// and one alert could hold the watcher for 36 s. The sends do not depend on each other.
describe('dispatchMatches sends to every channel at the same time', () => {
  let dir: string
  let prevPath: string | undefined
  const userId = randomUUID()
  /** Provider calls in the order they STARTED, and how many were open at once. */
  let started: string[]
  let open: number
  let mostOpen: number
  let finish: Record<string, (response: unknown) => void>

  /** A provider whose answer the test controls. */
  function provider(name: string) {
    return (async () => {
      started.push(name)
      open += 1
      mostOpen = Math.max(mostOpen, open)
      const response = await new Promise((resolve) => {
        finish[name] = resolve
      })
      open -= 1
      if (response instanceof Error) throw response
      return response
    }) as unknown as typeof fetch
  }
  const deps = () => ({
    smsDeps: { fetchImpl: provider('sms'), accountSid: 'AC', authToken: 't', fromNumber: '+15550000000' },
    emailDeps: { apiKey: 're_x', fetchImpl: provider('email') },
    pushoverDeps: { appToken: 'a', userKey: 'u', fetchImpl: provider('push') },
  })
  const OK = {
    sms: { ok: true, status: 201, json: async () => ({ sid: 'SM1', status: 'queued' }) },
    email: { ok: true, status: 200, json: async () => ({ id: 'em1' }) },
    push: { ok: true, status: 200, json: async () => ({ status: 1 }) },
  }
  const refused = (status: number) => ({ ok: false, status, json: async () => ({ message: 'no' }) })
  const turn = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r))
  }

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

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'campscout-parallel-'))
    prevPath = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = join(dir, 'd.sqlite')
    __resetDbForTests(null)
    __resetProviderAccountAlertForTests()
    const db = getDb()
    db.insert(users).values({ id: userId, googleSub: 's', email: 'a@b.com' }).run()
    db.insert(userSettings)
      .values({ userId, phone: '+15551112222', smsEnabled: true, email: 'me@example.com', emailEnabled: true })
      .run()
    started = []
    open = 0
    mostOpen = 0
    finish = {}
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    __resetDbForTests(null)
    if (prevPath === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts all three sends before any of them has answered', async () => {
    const done = dispatchMatches(getDb(), watch(), match, deps())
    await turn()

    expect(started).toEqual(['sms', 'email', 'push'])
    expect(mostOpen).toBe(3)

    finish.sms(OK.sms)
    finish.email(OK.email)
    finish.push(OK.push)
    expect((await done).sent).toBe(3)
  })

  it('does not make email and push wait for an SMS provider that never answers quickly', async () => {
    const done = dispatchMatches(getDb(), watch(), match, deps())
    await turn()

    // SMS is still open; the other two can already finish.
    expect(Object.keys(finish).sort()).toEqual(['email', 'push', 'sms'])
    finish.push(OK.push)
    finish.email(OK.email)
    await turn()
    finish.sms(OK.sms)

    expect((await done).sent).toBe(3)
  })

  it('writes the record only after every send has answered', async () => {
    const db = getDb()
    const done = dispatchMatches(db, watch(), match, deps())
    await turn()
    finish.sms(OK.sms)
    finish.email(OK.email)
    await turn()

    expect(db.select().from(alertsSent).all()).toHaveLength(0)

    finish.push(OK.push)
    await done
    expect(db.select().from(alertsSent).all()).toHaveLength(1)
  })

  it('reports the same result whatever order the providers answer in', async () => {
    const run = async (order: Array<'sms' | 'email' | 'push'>) => {
      __resetDbForTests(null)
      rmSync(join(dir, 'd.sqlite'), { force: true })
      const db = getDb()
      db.insert(users).values({ id: userId, googleSub: 's', email: 'a@b.com' }).run()
      db.insert(userSettings)
        .values({ userId, phone: '+15551112222', smsEnabled: true, email: 'me@example.com', emailEnabled: true })
        .run()
      __resetProviderAccountAlertForTests()
      started = []
      finish = {}
      const answers = { sms: refused(400), email: OK.email, push: refused(500) }
      const done = dispatchMatches(db, watch(), match, deps())
      await turn()
      for (const name of order) {
        finish[name](answers[name])
        await turn()
      }
      const result = await done
      const row = db.select().from(alertsSent).all()[0]
      return { result, channel: row.channel, status: row.deliveryStatus }
    }

    const inOrder = await run(['sms', 'email', 'push'])
    const reversed = await run(['push', 'email', 'sms'])

    expect(inOrder.result).toEqual({
      sent: 1,
      skipped: 0,
      failed: 2,
      unconfirmed: 0,
      worthRetrying: 1,
      errors: [expect.stringMatching(/^sms\b/), expect.stringMatching(/^push\b/)],
    })
    expect(reversed).toEqual(inOrder)
    expect(inOrder.channel).toBe('sms+email+push')
    expect(inOrder.status).toBe('sent')
  })

  it('still sends one message per channel', async () => {
    const done = dispatchMatches(getDb(), watch(), match, deps())
    await turn()
    finish.sms(OK.sms)
    finish.email(OK.email)
    finish.push(OK.push)
    await done

    expect(started).toHaveLength(3)
  })

  it('sends only to the channels that are set up', async () => {
    const prev = { a: process.env.PUSHOVER_APP_TOKEN, u: process.env.PUSHOVER_USER_KEY, r: process.env.RESEND_API_KEY }
    delete process.env.PUSHOVER_APP_TOKEN
    delete process.env.PUSHOVER_USER_KEY
    delete process.env.RESEND_API_KEY
    try {
      const done = dispatchMatches(getDb(), watch(), match, { smsDeps: deps().smsDeps })
      await turn()

      expect(started).toEqual(['sms'])
      finish.sms(OK.sms)
      expect((await done).sent).toBe(1)
    } finally {
      if (prev.a !== undefined) process.env.PUSHOVER_APP_TOKEN = prev.a
      if (prev.u !== undefined) process.env.PUSHOVER_USER_KEY = prev.u
      if (prev.r !== undefined) process.env.RESEND_API_KEY = prev.r
    }
  })
})
