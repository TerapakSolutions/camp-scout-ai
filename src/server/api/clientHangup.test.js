/** @jest-environment node */
import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import { ASK_ROUTE_PATH, createAskRouteMiddleware } from './askRoute.js'
import { CAMP_SCOUT_API_TOKEN_ENV, resetRateLimitState } from './apiProtection.js'
import { readJsonRequestBody } from './jsonBody.js'
import { handleWatchRoutes } from './watchRoute.js'
import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  CLIENT_CLOSED_REQUEST_STATUS,
  RequestClosedBeforeBodyError,
  isClientGoneBeforeBody,
} from './requestGuardrails.js'
import { getAllRecords, resetAiUsageStore } from '../ai/aiUsageStore.js'
import { resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import { resetBudgetLogState } from '../ai/aiBudget.js'
import { getDb, __resetDbForTests } from '../db/index.js'
import { users } from '../db/schema.js'
import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'

// A client that hangs up before its body has arrived is not a server error. It was recorded as a
// 500, so the AI usage counts showed a server failure for every abandoned request, and the routes
// wrote an answer to a connection that was already gone.
describe('a client that hangs up before its body has arrived', () => {
  describe('readJsonRequestBody', () => {
    it('rejects with its own error, so a route can tell it from a failure', async () => {
      const req = new EventEmitter()
      req.destroy = jest.fn()
      const read = readJsonRequestBody(req, { timeoutMs: 5_000 })
      req.emit('data', Buffer.from('{"question":"Wh'))
      req.emit('close')

      await expect(read).rejects.toBeInstanceOf(RequestClosedBeforeBodyError)
    })

    it('still resolves when the connection closes after the body ended', async () => {
      const req = new EventEmitter()
      req.destroy = jest.fn()
      const read = readJsonRequestBody(req, { timeoutMs: 5_000 })
      req.emit('data', Buffer.from('{"a":1}'))
      req.emit('end')
      req.emit('close')

      await expect(read).resolves.toEqual({ a: 1 })
    })

    // Over a real connection a reset arrives as an "aborted" error on the request, before `close`.
    it('passes a request stream error on unchanged, and a route can still recognise it', async () => {
      const req = new EventEmitter()
      req.destroy = jest.fn()
      const read = readJsonRequestBody(req, { timeoutMs: 5_000 })
      const reset = Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
      req.emit('error', reset)

      const error = await read.catch((e) => e)
      expect(error).toBe(reset)
      expect(isClientGoneBeforeBody(error)).toBe(true)
    })

    // A provider call can fail with the very same code. That is a failure, not a hang-up.
    it.each([
      ['an error with the same code from somewhere else', () => Object.assign(new Error('aborted'), { code: 'ECONNRESET' })],
      ['a syntax error', () => new SyntaxError('bad')],
      ['a string', () => 'aborted'],
      ['nothing', () => undefined],
    ])('does not take %s for a hang-up', (_name, make) => {
      expect(isClientGoneBeforeBody(make())).toBe(false)
    })
  })

  const NAMES = ['DATABASE_PATH', 'SESSION_SECRET', API_JSON_BODY_READ_TIMEOUT_MS_ENV, CAMP_SCOUT_API_TOKEN_ENV, 'AI_ENABLED']
  const prev = {}
  let dir
  let server
  let statuses

  const listen = async (handler) => {
    statuses = []
    server = createServer((req, res) => {
      // Every answer a route writes goes through `end`, whichever way it set the status.
      const end = res.end.bind(res)
      res.end = (...args) => {
        statuses.push(res.statusCode)
        return end(...args)
      }
      handler(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  }

  /** Sends the bytes, hangs up after `hangUpAfterMs` if given, and resolves with what came back. */
  const exchange = (bytes, { hangUpAfterMs } = {}) =>
    new Promise((resolve, reject) => {
      let received = ''
      const socket = connect(server.address().port, '127.0.0.1', () => {
        socket.write(bytes)
        if (hangUpAfterMs !== undefined) setTimeout(() => socket.destroy(), hangUpAfterMs)
      })
      socket.on('data', (chunk) => {
        received += chunk.toString('utf8')
      })
      socket.on('close', () => resolve(received))
      socket.on('error', reject)
    })
  const settle = () => new Promise((r) => setTimeout(r, 120))

  beforeEach(() => {
    for (const name of NAMES) prev[name] = process.env[name]
    dir = mkdtempSync(join(tmpdir(), 'campscout-hangup-'))
    process.env.DATABASE_PATH = join(dir, 'h.sqlite')
    process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '5000'
    __resetDbForTests(null)
  })

  afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve))
    server = undefined
    jest.restoreAllMocks()
    __resetDbForTests(null)
    for (const name of NAMES) {
      if (prev[name] === undefined) delete process.env[name]
      else process.env[name] = prev[name]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  describe('on an AI route', () => {
    beforeEach(async () => {
      process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
      delete process.env.AI_ENABLED
      resetRateLimitState()
      resetBudgetLogState()
      resetAiUsageStore()
      resetAuditLog()
      resetAiOperationsState()
      jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
      await listen((req, res) => void middleware(req, res, () => res.end()))
    })

    const head = (length) =>
      `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\n` +
      'Host: localhost\r\n' +
      'Authorization: Bearer test-api-token\r\n' +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${length}\r\n\r\n`

    it('is recorded as "client closed the request", not as a server error', async () => {
      await exchange(`${head(200)}{"question":"Wh`, { hangUpAfterMs: 40 })
      await settle()

      const recorded = getAllRecords().map((r) => r.responseStatus)
      expect(recorded).toEqual([CLIENT_CLOSED_REQUEST_STATUS])
      expect(CLIENT_CLOSED_REQUEST_STATUS).toBe(499)
    })

    it('writes no answer to the connection that is gone', async () => {
      await exchange(`${head(200)}{"question":"Wh`, { hangUpAfterMs: 40 })
      await settle()

      expect(statuses).toEqual([])
    })

    it('still answers 200 to a complete request', async () => {
      const body = JSON.stringify({ question: 'What is the best campground near Lake Tahoe?' })
      const text = await exchange(
        `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer test-api-token\r\n` +
          `Content-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      )

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 200 OK')
      expect(getAllRecords().map((r) => r.responseStatus)).toEqual([200])
    })

    it('still answers 400 to a complete body that is not JSON', async () => {
      const text = await exchange(
        `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer test-api-token\r\n` +
          'Content-Type: application/json\r\nConnection: close\r\nContent-Length: 5\r\n\r\n{nope',
      )

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
    })
  })

  describe('on a watch route', () => {
    const USER = randomUUID()
    let cookie

    beforeEach(async () => {
      process.env.SESSION_SECRET = 'test-secret-at-least-16-chars-long'
      getDb()
        .insert(users)
        .values([{ id: USER, email: 'camper@example.test', googleSub: `sub-${USER}`, name: 'Camper' }])
        .run()
      cookie = `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.test' })}`
      await listen((req, res) => {
        handleWatchRoutes(req, res).then((handled) => {
          if (!handled) res.end('not handled')
        })
      })
    })

    const head = (method, path, length) =>
      `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nCookie: ${cookie}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${length}\r\n`

    it.each([
      ['POST', '/api/watches'],
      ['PUT', '/api/settings/contact'],
    ])('writes no answer when a %s %s client hangs up mid-body', async (method, path) => {
      await exchange(`${head(method, path, 200)}\r\n{"platform":"rec`, { hangUpAfterMs: 40 })
      await settle()

      expect(statuses).toEqual([])
    })

    it('still answers 400 to a complete body that is not JSON', async () => {
      const text = await exchange(`${head('POST', '/api/watches', 5)}Connection: close\r\n\r\n{nope`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
      expect(statuses).toEqual([400])
    })
  })
})
