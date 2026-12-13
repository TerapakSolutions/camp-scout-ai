/** @jest-environment node */
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import { ASK_ROUTE_PATH, createAskRouteMiddleware } from './askRoute.js'
import { CAMP_SCOUT_API_TOKEN_ENV, resetRateLimitState } from './apiProtection.js'
import { resetAiUsageStore } from '../ai/aiUsageStore.js'
import { resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import { aiRequestsInFlight, reserveAiRequest, resetBudgetLogState } from '../ai/aiBudget.js'
import { getBudgetUsage } from '../db/budgetRepository.js'
import { __resetDbForTests } from '../db/index.js'

// The budget was checked when a request arrived, and usage was written when its answer came
// back. Requests that arrive together all saw the same "under the limit" and all made a paid
// call. A request that is being answered now counts against the limit while it is in flight.
describe('AI budget: requests that are being answered at the same moment', () => {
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
    CAMP_SCOUT_API_TOKEN_ENV,
  ]
  const prev = {}
  let dir
  let paidCalls
  /** Paid calls wait here until the test lets them finish. */
  let release
  let gate

  const slowProvider = {
    name: 'openai',
    async generateAnswer(request) {
      paidCalls += 1
      await gate
      return fakeAnswerProvider.generateAnswer(request)
    },
  }
  const failingProvider = {
    name: 'openai',
    async generateAnswer() {
      paidCalls += 1
      await gate
      throw new Error('provider is down')
    },
  }

  function ask(provider = slowProvider, body = { question: 'What are the bear food storage rules?', campgroundId: 'yosemite-upper-pines' }) {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = ASK_ROUTE_PATH
    req.headers = { authorization: 'Bearer test-api-token' }
    req.socket = { remoteAddress: '127.0.0.1' }
    queueMicrotask(() => {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'))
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
      setHeader() {},
      end(text) {
        state.body = text
      },
    }
    const middleware = createAskRouteMiddleware({ answerProvider: provider })
    return middleware(req, res, jest.fn()).then(() => state.statusCode ?? 200)
  }
  /** Let every request that has arrived reach its paid call or its refusal. */
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
  }
  const count = (statuses, status) => statuses.filter((s) => s === status).length

  beforeEach(() => {
    for (const name of ENV) prev[name] = process.env[name]
    for (const name of ENV) delete process.env[name]
    dir = mkdtempSync(join(tmpdir(), 'campscout-inflight-'))
    process.env.DATABASE_PATH = join(dir, 'b.sqlite')
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.AI_ENABLED = 'true'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '1000'
    __resetDbForTests(null)
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog()
    resetAiOperationsState()
    resetBudgetLogState()
    paidCalls = 0
    gate = new Promise((r) => {
      release = r
    })
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    release()
    jest.restoreAllMocks()
    __resetDbForTests(null)
    for (const name of ENV) {
      if (prev[name] === undefined) delete process.env[name]
      else process.env[name] = prev[name]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('makes no more paid calls than the daily request limit when ten arrive together', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '3'
    const all = Array.from({ length: 10 }, () => ask())
    await settle()
    expect(paidCalls).toBe(3)
    release()
    const statuses = await Promise.all(all)
    expect(count(statuses, 200)).toBe(3)
    expect(count(statuses, 503)).toBe(7)
    expect(getBudgetUsage().daily.requests).toBe(3)
    expect(aiRequestsInFlight()).toBe(0)
  })

  it('does the same for the hourly request limit', async () => {
    process.env.AI_HOURLY_REQUEST_LIMIT = '2'
    const all = Array.from({ length: 6 }, () => ask())
    await settle()
    expect(paidCalls).toBe(2)
    release()
    expect(count(await Promise.all(all), 503)).toBe(4)
  })

  it('holds room in the dollar limit for each request in flight, at the most one request may cost', async () => {
    process.env.AI_DAILY_BUDGET_USD = '0.03'
    process.env.AI_MAX_REQUEST_COST_USD = '0.01'
    const all = Array.from({ length: 10 }, () => ask())
    await settle()
    expect(paidCalls).toBe(3)
    release()
    await Promise.all(all)
  })

  it('does the same for the hourly dollar limit', async () => {
    process.env.AI_HOURLY_DOLLAR_LIMIT = '0.02'
    process.env.AI_MAX_REQUEST_COST_USD = '0.01'
    const all = Array.from({ length: 5 }, () => ask())
    await settle()
    expect(paidCalls).toBe(2)
    release()
    await Promise.all(all)
  })

  it('gives room back once only, however often the same request asks', () => {
    const first = reserveAiRequest()
    const second = reserveAiRequest()
    first()
    first()
    first()
    expect(aiRequestsInFlight()).toBe(1)
    second()
    expect(aiRequestsInFlight()).toBe(0)
  })

  it('gives the room back when a request finishes, so later requests are still served', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '5'
    const first = [ask(), ask()]
    await settle()
    release()
    expect(await Promise.all(first)).toEqual([200, 200])
    gate = Promise.resolve()
    expect(await ask()).toBe(200)
    expect(await ask()).toBe(200)
    expect(await ask()).toBe(200)
    expect(await ask()).toBe(503)
    expect(paidCalls).toBe(5)
  })

  it('gives the room back when the paid call fails', async () => {
    process.env.AI_HOURLY_REQUEST_LIMIT = '2'
    const failed = [ask(failingProvider), ask(failingProvider)]
    await settle()
    expect(paidCalls).toBe(2)
    expect(aiRequestsInFlight()).toBe(2)
    release()
    await Promise.all(failed)
    expect(aiRequestsInFlight()).toBe(0)
    // Whatever the failed calls were charged as, nothing is still held "in flight": with the
    // limit lifted, the next request is served.
    process.env.AI_HOURLY_REQUEST_LIMIT = '100'
    gate = Promise.resolve()
    expect(await ask()).toBe(200)
  })

  it('gives the room back when the request body is not valid, and holds none for it', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '1'
    expect(await ask(slowProvider, '{not json')).toBe(400)
    expect(await ask(slowProvider, '{also not json')).toBe(400)
    expect(aiRequestsInFlight()).toBe(0)
    gate = Promise.resolve()
    expect(await ask()).toBe(200)
    expect(paidCalls).toBe(1)
  })

  it('does not hold room when no limit is set', async () => {
    const all = Array.from({ length: 10 }, () => ask())
    await settle()
    expect(paidCalls).toBe(10)
    release()
    expect(count(await Promise.all(all), 200)).toBe(10)
  })
})
