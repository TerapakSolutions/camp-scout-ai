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

// The email sender throws here, and each test picks what it throws. The real sender does not
// throw. Some thrown values cannot be turned into text the ordinary way: describing them must not
// throw a second time, because that second throw would leave the dispatch and fail the watcher's
// whole tick.
const mockThrown: { value: unknown } = { value: undefined }
jest.mock('./emailSender.js', () => ({
  ...jest.requireActual('./emailSender.js'),
  emailConfigured: () => true,
  sendEmail: async () => {
    throw mockThrown.value
  },
}))

describe('dispatchMatches when the email sender throws', () => {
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

  const smsOk = {
    fetchImpl: (async () => ({ ok: true, status: 201, json: async () => ({ sid: 'SM1' }) })) as unknown as typeof fetch,
    accountSid: 'ACtest',
    authToken: 'tok',
    fromNumber: '+15559990000',
  }
  const run = () => dispatchMatches(getDb(), watch, match, { smsDeps: smsOk })
  const logLines = () => logged.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'campscout-emailthrows-'))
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

  it('keeps the SMS, counts the email as "may have been delivered", and writes the record', async () => {
    mockThrown.value = new Error('email sender blew up for me@example.com')

    const result = await run()

    expect(result).toMatchObject({ sent: 1, failed: 1, unconfirmed: 1, worthRetrying: 0 })
    expect(result.errors).toEqual(['email: threw: email sender blew up for [email]'])
    const rows = getDb().select().from(alertsSent).all()
    expect(rows).toHaveLength(1)
    expect(rows[0].channel).toBe('sms+email')
    expect(rows[0].deliveryStatus).toBe('sent')
    expect(logLines()).toEqual([expect.objectContaining({ msg: 'notify_sender_threw', channel: 'email' })])
    expect(ownerAlerts).toBe(0)
  })

  const hostile = (name: string): unknown => {
    const boom = () => {
      throw new Error('describing it threw')
    }
    switch (name) {
      case 'an object with no prototype':
        return Object.create(null)
      case 'an object whose toString throws':
        return { toString: boom }
      case 'an Error whose message getter throws':
        return Object.defineProperty(new Error('x'), 'message', { get: boom })
      case 'an Error whose stack getter throws':
        return Object.defineProperty(new Error('stack trouble'), 'stack', { get: boom })
      case 'an Error whose message is not text':
        return Object.assign(new Error('x'), { message: 42 })
      case 'an Error whose stack is not text':
        return Object.assign(new Error('odd stack'), { stack: { not: 'text' } })
      case 'a symbol':
        return Symbol('nope')
      default:
        return undefined
    }
  }

  it.each([
    ['an object with no prototype'],
    ['an object whose toString throws'],
    ['an Error whose message getter throws'],
    ['an Error whose stack getter throws'],
    ['an Error whose message is not text'],
    ['an Error whose stack is not text'],
    ['a symbol'],
    ['undefined'],
  ])('still resolves, keeps the SMS and writes the record when it throws %s', async (name) => {
    mockThrown.value = hostile(name)

    const result = await run()

    expect(result).toMatchObject({ sent: 1, failed: 1, unconfirmed: 1, worthRetrying: 0 })
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatch(/^email: threw: \S/)
    expect(getDb().select().from(alertsSent).all()).toHaveLength(1)
    const lines = logLines()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ scope: 'notify', msg: 'notify_sender_threw', channel: 'email' })
    expect(typeof lines[0].error).toBe('string')
  })

  it.each([
    ['an object with no prototype', 'email: threw: (a thrown value that cannot be shown)'],
    ['an object whose toString throws', 'email: threw: (a thrown value that cannot be shown)'],
    ['an Error whose message getter throws', 'email: threw: (a thrown value that cannot be shown)'],
    ['an Error whose stack getter throws', 'email: threw: stack trouble'],
    ['an Error whose message is not text', 'email: threw: 42'],
    ['a symbol', 'email: threw: Symbol(nope)'],
    ['undefined', 'email: threw: undefined'],
  ])('names what it can when it throws %s', async (name, expected) => {
    mockThrown.value = hostile(name)

    expect((await run()).errors).toEqual([expected])
  })

  it('leaves the stack out of the log when the stack is not text', async () => {
    mockThrown.value = hostile('an Error whose stack is not text')

    await run()

    expect(logLines()[0]).toEqual({ scope: 'notify', msg: 'notify_sender_threw', channel: 'email', error: 'odd stack' })
  })

  // A thrown message with nothing in it would leave "threw: " with no clue what threw.
  it.each([
    ['an Error with an empty message', () => new TypeError(''), 'email: threw: TypeError (no message)'],
    ['an Error with a blank message', () => new RangeError('   '), 'email: threw: RangeError (no message)'],
    ['an empty string', () => '', 'email: threw: (no message)'],
    [
      'an Error with an empty message and a name that cannot be read',
      () =>
        Object.defineProperty(new Error(''), 'name', {
          get: () => {
            throw new Error('no name')
          },
        }),
      'email: threw: (no message)',
    ],
    [
      'an Error with an empty message and a name that is not text',
      () => Object.assign(new Error(''), { name: { not: 'text' } }),
      'email: threw: (no message)',
    ],
  ])('says what threw when it throws %s', async (_name, make, expected) => {
    mockThrown.value = make()

    const result = await run()

    expect(result.errors).toEqual([expected])
    expect(logLines()[0].error).toBe(expected.replace('email: threw: ', ''))
  })

  // A sender that throws a huge message must not put all of it in the tick log.
  describe('a very long thrown message', () => {
    const long = 'word '.repeat(2000)

    it('is shortened in the result and in the log', async () => {
      mockThrown.value = new Error(long)

      const result = await run()

      expect(result.errors).toHaveLength(1)
      expect(result.errors[0].startsWith('email: threw: word word')).toBe(true)
      expect(result.errors[0].length).toBeLessThanOrEqual('email: threw: '.length + 500)
      expect(String(logLines()[0].error).length).toBeLessThanOrEqual(500)
    })

    it('says that it was shortened', async () => {
      mockThrown.value = new Error(long)

      const result = await run()

      expect(result.errors[0].endsWith('…')).toBe(true)
      expect(String(logLines()[0].error).endsWith('…')).toBe(true)
    })

    it('leaves a message of 500 characters as it is', async () => {
      const text = 'm'.repeat(500)
      mockThrown.value = new Error(text)

      expect((await run()).errors).toEqual([`email: threw: ${text}`])
    })

    // Each case is its own dispatch: a second dispatch of the same slot sends nothing.
    it.each([1, 4, 7, 10, 12, 13, 14, 17, 21, 30])(
      'leaves no part of a phone number or address when the shortening lands %i characters into them',
      async (kept) => {
        mockThrown.value = new Error('x'.repeat(500 - kept - 1) + ' +15551112222 me@example.com and more')

        const result = await run()

        expect(result.errors).toHaveLength(1)
        expect(result.errors[0]).not.toMatch(/\d|me@|exam/)
        expect(String(logLines()[0].error)).not.toMatch(/\d|me@|exam/)
      },
    )
  })

  it('still logs the stack of an ordinary Error', async () => {
    mockThrown.value = new Error('plain')

    await run()

    expect(String(logLines()[0].stack)).toContain('Error: plain')
  })
})
