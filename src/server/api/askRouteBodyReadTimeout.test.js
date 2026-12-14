/** @jest-environment node */
import { EventEmitter } from 'events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import { ASK_ROUTE_PATH, DONATE_ROUTE_PATH, createAskRouteMiddleware, readJsonRequestBody } from './askRoute.js'
import { CAMP_SCOUT_API_TOKEN_ENV, resetRateLimitState } from './apiProtection.js'
import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  DEFAULT_JSON_BODY_READ_TIMEOUT_MS,
  JsonBodyReadTimeoutError,
  JsonBodyTooLargeError,
  resolveJsonBodyReadTimeoutMs,
} from './requestGuardrails.js'
import { resetAiUsageStore } from '../ai/aiUsageStore.js'
import { resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import { aiRequestsInFlight, resetBudgetLogState } from '../ai/aiBudget.js'
import { getBudgetUsage } from '../db/budgetRepository.js'
import { __resetDbForTests } from '../db/index.js'

// A paid request holds room in the AI budget from the moment it passes the budget check. The
// body is read after that, and nothing bounded how long a client could take to send it except
// Node's own 300 s request limit. A client that sent its body slowly held the room the whole time.
describe('reading a request body has a time limit', () => {
  describe('readJsonRequestBody', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const fakeRequest = () => {
      const req = new EventEmitter()
      req.destroy = jest.fn()
      return req
    }
    /** The promise's outcome, without leaving a rejection unhandled while timers advance. */
    const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))

    it('gives up when the body has not finished within the limit', async () => {
      const result = outcome(readJsonRequestBody(fakeRequest(), { timeoutMs: 5_000 }))

      jest.advanceTimersByTime(4_999)
      await Promise.resolve()
      jest.advanceTimersByTime(1)

      expect((await result).error).toBeInstanceOf(JsonBodyReadTimeoutError)
    })

    it('counts the whole read, so a body that keeps trickling in still gives up', async () => {
      const req = fakeRequest()
      const result = outcome(readJsonRequestBody(req, { timeoutMs: 5_000 }))

      for (let i = 0; i < 5; i += 1) {
        jest.advanceTimersByTime(1_000)
        req.emit('data', Buffer.from(' '))
      }

      expect((await result).error).toBeInstanceOf(JsonBodyReadTimeoutError)
    })

    it('reads a body that finishes in time and leaves no timer behind', async () => {
      const req = fakeRequest()
      const result = outcome(readJsonRequestBody(req, { timeoutMs: 5_000 }))

      jest.advanceTimersByTime(4_000)
      req.emit('data', Buffer.from('{"question":"hi"}'))
      req.emit('end')

      expect((await result).value).toEqual({ question: 'hi' })
      expect(jest.getTimerCount()).toBe(0)
    })

    it('still refuses a body that is too large, and leaves no timer behind', async () => {
      const req = fakeRequest()
      const result = outcome(readJsonRequestBody(req, { timeoutMs: 5_000, maxBytes: 4 }))

      req.emit('data', Buffer.from('12345'))

      expect((await result).error).toBeInstanceOf(JsonBodyTooLargeError)
      expect(jest.getTimerCount()).toBe(0)
    })

    it('leaves no timer behind when the request errors', async () => {
      const req = fakeRequest()
      const result = outcome(readJsonRequestBody(req, { timeoutMs: 5_000 }))

      req.emit('error', new Error('socket reset'))

      expect((await result).error.message).toBe('socket reset')
      expect(jest.getTimerCount()).toBe(0)
    })

    it('stops waiting when the client goes away before the body ends', async () => {
      const req = fakeRequest()
      const result = outcome(readJsonRequestBody(req, { timeoutMs: 5_000 }))

      req.emit('data', Buffer.from('{"quest'))
      req.emit('close')

      expect((await result).error).toBeInstanceOf(Error)
      expect(jest.getTimerCount()).toBe(0)
    })

    it('uses the configured limit by default', () => {
      const before = process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
      try {
        delete process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
        expect(resolveJsonBodyReadTimeoutMs()).toBe(DEFAULT_JSON_BODY_READ_TIMEOUT_MS)
        expect(DEFAULT_JSON_BODY_READ_TIMEOUT_MS).toBe(10_000)
        process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '2500'
        expect(resolveJsonBodyReadTimeoutMs()).toBe(2_500)
        process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '0'
        expect(resolveJsonBodyReadTimeoutMs()).toBe(DEFAULT_JSON_BODY_READ_TIMEOUT_MS)
      } finally {
        if (before === undefined) delete process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
        else process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = before
      }
    })
  })

  describe('the AI routes', () => {
    const ENV = [
      'AI_ENABLED',
      'OPENAI_ANSWER_PROVIDER',
      'AI_DAILY_REQUEST_LIMIT',
      'AI_HOURLY_REQUEST_LIMIT',
      'AI_DAILY_BUDGET_USD',
      'AI_DAILY_DOLLAR_LIMIT',
      'AI_HOURLY_DOLLAR_LIMIT',
      'AI_MAX_REQUEST_COST_USD',
      'API_RATE_LIMIT_ASK_PER_MINUTE',
      'AI_MAINTENANCE_MODE',
      'DATABASE_PATH',
      API_JSON_BODY_READ_TIMEOUT_MS_ENV,
      CAMP_SCOUT_API_TOKEN_ENV,
    ]
    const VALID = { question: 'What are the bear food storage rules?', campgroundId: 'yosemite-upper-pines' }
    const prev = {}
    let dir
    let paidCalls
    const provider = {
      name: 'openai',
      async generateAnswer(request) {
        paidCalls += 1
        return fakeAnswerProvider.generateAnswer(request)
      },
    }

    /** `body: undefined` sends a first piece and never finishes. */
    function post(body, path = ASK_ROUTE_PATH) {
      const req = new EventEmitter()
      req.method = 'POST'
      req.url = path
      req.headers = { authorization: 'Bearer test-api-token' }
      req.socket = { remoteAddress: '127.0.0.1' }
      req.destroy = jest.fn()
      queueMicrotask(() => {
        if (body === undefined) {
          req.emit('data', Buffer.from('{"question":"Wh'))
          return
        }
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
        req.emit('end')
      })
      const state = { headers: {} }
      const res = {
        set statusCode(value) {
          state.statusCode = value
        },
        get statusCode() {
          return state.statusCode ?? 200
        },
        setHeader(name, value) {
          state.headers[name.toLowerCase()] = value
        },
        end() {},
      }
      return createAskRouteMiddleware({ answerProvider: provider })(req, res, jest.fn()).then(() => ({
        status: state.statusCode ?? 200,
        headers: state.headers,
      }))
    }
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r))
    }

    beforeEach(() => {
      for (const name of ENV) prev[name] = process.env[name]
      for (const name of ENV) delete process.env[name]
      dir = mkdtempSync(join(tmpdir(), 'campscout-bodytimeout-'))
      process.env.DATABASE_PATH = join(dir, 'b.sqlite')
      process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
      process.env.AI_ENABLED = 'true'
      process.env.OPENAI_ANSWER_PROVIDER = 'openai'
      process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '1000'
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '60'
      __resetDbForTests(null)
      resetRateLimitState()
      resetAiUsageStore()
      resetAuditLog()
      resetAiOperationsState()
      resetBudgetLogState()
      paidCalls = 0
      jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    })

    afterEach(() => {
      jest.restoreAllMocks()
      __resetDbForTests(null)
      for (const name of ENV) {
        if (prev[name] === undefined) delete process.env[name]
        else process.env[name] = prev[name]
      }
      rmSync(dir, { recursive: true, force: true })
    })

    it('answers 408 and gives the budget room back when a body never finishes', async () => {
      process.env.AI_DAILY_REQUEST_LIMIT = '1'
      // The time limit runs on a clock this test moves by hand. On a real clock a busy CI runner
      // could use up the 60 ms before the check below, and the request was already answered
      // (seen once on CI, 2026-12-14: expected 1 in flight, got 0).
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick', 'performance', 'Date'] })
      let result
      try {
        const slow = post(undefined)
        await settle()
        // While it is being read the request holds the only slot.
        expect(aiRequestsInFlight()).toBe(1)

        // One millisecond short of the limit it is still waiting.
        jest.advanceTimersByTime(59)
        await settle()
        expect(aiRequestsInFlight()).toBe(1)

        jest.advanceTimersByTime(1)
        result = await slow
      } finally {
        jest.useRealTimers()
      }

      expect(result.status).toBe(408)
      expect(result.headers.connection).toBe('close')
      expect(aiRequestsInFlight()).toBe(0)
      expect(paidCalls).toBe(0)
      expect(getBudgetUsage().daily.requests).toBe(0)

      // The slot is free again: a real question is answered.
      expect((await post(VALID)).status).toBe(200)
      expect(paidCalls).toBe(1)
    })

    it('does not time out a body that arrives in time', async () => {
      expect((await post(VALID)).status).toBe(200)

      await new Promise((r) => setTimeout(r, 90))
      expect(aiRequestsInFlight()).toBe(0)
      expect(getBudgetUsage().daily.requests).toBe(1)
    })

    it('answers 408 on the donate route too', async () => {
      const result = await post(undefined, DONATE_ROUTE_PATH)

      expect(result.status).toBe(408)
      expect(result.headers.connection).toBe('close')
    })
  })

  // The fakes above cannot show what a real client sees. This sends a real, unfinished request
  // over a socket to a real server.
  describe('over a real connection', () => {
    const NAMES = ['DATABASE_PATH', API_JSON_BODY_READ_TIMEOUT_MS_ENV, CAMP_SCOUT_API_TOKEN_ENV, 'AI_ENABLED']
    const prev = {}
    let dir
    let server

    beforeEach(async () => {
      for (const name of NAMES) prev[name] = process.env[name]
      dir = mkdtempSync(join(tmpdir(), 'campscout-bodytimeout-real-'))
      process.env.DATABASE_PATH = join(dir, 'b.sqlite')
      process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '150'
      delete process.env.AI_ENABLED
      __resetDbForTests(null)
      resetRateLimitState()
      resetBudgetLogState()
      jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
      server = createServer((req, res) => {
        void middleware(req, res, () => res.end())
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    })

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve))
      jest.restoreAllMocks()
      __resetDbForTests(null)
      for (const name of NAMES) {
        if (prev[name] === undefined) delete process.env[name]
        else process.env[name] = prev[name]
      }
      rmSync(dir, { recursive: true, force: true })
    })

    /** Sends raw bytes, optionally hangs up after `hangUpAfterMs`, and resolves with what came back. */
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

    it('still answers a complete request', async () => {
      const body = JSON.stringify({ question: 'What are the bear food storage rules?', campgroundId: 'yosemite-upper-pines' })

      const text = await exchange(
        `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\n` +
          'Host: localhost\r\n' +
          'Authorization: Bearer test-api-token\r\n' +
          'Content-Type: application/json\r\n' +
          'Connection: close\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          '\r\n' +
          body,
      )

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 200 OK')
      expect(text).toContain('"answer"')
    })

    it('gives the budget room back when the client hangs up mid-body', async () => {
      process.env.AI_ENABLED = 'true'
      const before = process.env.OPENAI_ANSWER_PROVIDER
      process.env.OPENAI_ANSWER_PROVIDER = 'openai'
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '5000'
      try {
        const done = exchange(
          `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\n` +
            'Host: localhost\r\n' +
            'Authorization: Bearer test-api-token\r\n' +
            'Content-Type: application/json\r\n' +
            'Content-Length: 200\r\n' +
            '\r\n' +
            '{"question":"Wh',
          { hangUpAfterMs: 60 },
        )
        await new Promise((r) => setTimeout(r, 30))
        expect(aiRequestsInFlight()).toBe(1)

        await done
        await new Promise((r) => setTimeout(r, 100))

        // Well before the 5 s limit: the hang-up itself ended the read.
        expect(aiRequestsInFlight()).toBe(0)
        // No provider call was made, so the abandoned request is not budget usage.
        expect(getBudgetUsage().daily.requests).toBe(0)
      } finally {
        if (before === undefined) delete process.env.OPENAI_ANSWER_PROVIDER
        else process.env.OPENAI_ANSWER_PROVIDER = before
      }
    })

    it('sends 408 and closes the connection when the body stops arriving', async () => {
      const started = Date.now()
      const { text, closedAfterMs } = await new Promise((resolve, reject) => {
        let received = ''
        const socket = connect(server.address().port, '127.0.0.1', () => {
          socket.write(
            `POST ${ASK_ROUTE_PATH} HTTP/1.1\r\n` +
              'Host: localhost\r\n' +
              'Authorization: Bearer test-api-token\r\n' +
              'Content-Type: application/json\r\n' +
              'Content-Length: 200\r\n' +
              '\r\n' +
              '{"question":"Wh',
          )
        })
        socket.on('data', (chunk) => {
          received += chunk.toString('utf8')
        })
        socket.on('close', () => resolve({ text: received, closedAfterMs: Date.now() - started }))
        socket.on('error', reject)
      })

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 408 Request Timeout')
      expect(text.toLowerCase()).toContain('connection: close')
      expect(closedAfterMs).toBeGreaterThanOrEqual(140)
      expect(closedAfterMs).toBeLessThan(3_000)
    })
  })
})
