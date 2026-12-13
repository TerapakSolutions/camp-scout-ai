/** @jest-environment node */
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import { OpenAiResponseError } from '../openai/errors.js'
import { ASK_ROUTE_PATH, SUMMARY_ROUTE_PATH, createAskRouteMiddleware } from './askRoute.js'
import { CAMP_SCOUT_API_TOKEN_ENV, resetRateLimitState } from './apiProtection.js'
import { resetAiUsageStore } from '../ai/aiUsageStore.js'
import { resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import { resetBudgetLogState } from '../ai/aiBudget.js'
import { getBudgetUsage } from '../db/budgetRepository.js'
import { __resetDbForTests } from '../db/index.js'

// A request the handler turns away as invalid (an empty question, for example) never reaches the
// AI provider and costs nothing. It was still counted as budget usage, so a few of them used up
// the request limit and the next real question was refused.
describe('AI budget: a request rejected as invalid before any provider call', () => {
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
    'API_RATE_LIMIT_SUMMARY_PER_MINUTE',
    'AI_MAINTENANCE_MODE',
    'DATABASE_PATH',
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
  const failingProvider = {
    name: 'openai',
    async generateAnswer() {
      paidCalls += 1
      throw new Error('provider is down')
    },
  }

  /** Fails the way a real provider does: the handler answers 502 instead of throwing. */
  const refusingProvider = {
    name: 'openai',
    async generateAnswer() {
      paidCalls += 1
      throw new OpenAiResponseError('upstream error', { status: 500 })
    },
  }

  function post(body, { path = ASK_ROUTE_PATH, answerProvider = provider } = {}) {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = path
    req.headers = { authorization: 'Bearer test-api-token' }
    req.socket = { remoteAddress: '127.0.0.1' }
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
      req.emit('end')
    })
    const state = {}
    const res = {
      set statusCode(value) {
        state.statusCode = value
      },
      get statusCode() {
        return state.statusCode ?? 200
      },
      setHeader() {},
      end() {},
    }
    return createAskRouteMiddleware({ answerProvider })(req, res, jest.fn()).then(() => state.statusCode ?? 200)
  }
  const counted = () => ({ daily: getBudgetUsage().daily.requests, hourly: getBudgetUsage().hourly.requests })

  beforeEach(() => {
    for (const name of ENV) prev[name] = process.env[name]
    for (const name of ENV) delete process.env[name]
    dir = mkdtempSync(join(tmpdir(), 'campscout-rejected-'))
    process.env.DATABASE_PATH = join(dir, 'b.sqlite')
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.AI_ENABLED = 'true'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '1000'
    process.env.API_RATE_LIMIT_SUMMARY_PER_MINUTE = '1000'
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

  it.each([
    ['an empty question', { question: '' }],
    ['a question of only spaces', { question: '   ' }],
    ['a body that is a list', []],
    ['a campground id with characters that are not allowed', { question: 'Is there water?', campgroundId: 'Bad Id!' }],
  ])('does not count %s as budget usage', async (_label, body) => {
    expect(await post(body)).toBe(400)

    expect(paidCalls).toBe(0)
    expect(counted()).toEqual({ daily: 0, hourly: 0 })
  })

  it('still answers a real question after invalid ones, at a daily request limit of 2', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '2'

    expect(await post({ question: '' })).toBe(400)
    expect(await post({ question: '' })).toBe(400)
    expect(await post({ question: '' })).toBe(400)

    expect(await post(VALID)).toBe(200)
    expect(paidCalls).toBe(1)
    expect(counted().daily).toBe(1)
  })

  it('still answers a real question after invalid ones, at an hourly request limit of 1', async () => {
    process.env.AI_HOURLY_REQUEST_LIMIT = '1'

    expect(await post({ question: '' })).toBe(400)
    expect(await post({ question: '' })).toBe(400)

    expect(await post(VALID)).toBe(200)
    expect(paidCalls).toBe(1)
  })

  it('does not count an invalid summary request', async () => {
    expect(await post({ campgroundId: '' }, { path: SUMMARY_ROUTE_PATH })).toBe(400)
    expect(await post({ campgroundId: 'Bad Id!' }, { path: SUMMARY_ROUTE_PATH })).toBe(400)

    expect(paidCalls).toBe(0)
    expect(counted()).toEqual({ daily: 0, hourly: 0 })
  })

  // Controls: the fix must not stop counting requests that did reach the provider.
  it('still counts an answered question', async () => {
    expect(await post(VALID)).toBe(200)

    expect(paidCalls).toBe(1)
    expect(counted()).toEqual({ daily: 1, hourly: 1 })
  })

  it('still counts a question whose provider call failed', async () => {
    const status = await post(VALID, { answerProvider: failingProvider })

    expect(status).toBeGreaterThanOrEqual(500)
    expect(paidCalls).toBe(1)
    expect(counted()).toEqual({ daily: 1, hourly: 1 })
  })

  it('still counts a question the provider answered with an error', async () => {
    expect(await post(VALID, { answerProvider: refusingProvider })).toBe(502)

    expect(paidCalls).toBe(1)
    expect(counted()).toEqual({ daily: 1, hourly: 1 })
  })

  it('still enforces the request limit on answered questions', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '1'

    expect(await post(VALID)).toBe(200)
    expect(await post({ question: '' })).toBe(503)
    expect(await post(VALID)).toBe(503)
    expect(paidCalls).toBe(1)
  })
})
