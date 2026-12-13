/** @jest-environment node */
import { EventEmitter } from 'events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import { SUMMARY_ROUTE_PATH, createAskRouteMiddleware } from './askRoute.js'
import { CAMP_SCOUT_API_TOKEN_ENV, resetRateLimitState } from './apiProtection.js'
import { resetAiUsageStore } from '../ai/aiUsageStore.js'
import { resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import { aiRequestsInFlight, getBudgetStatus, reserveAiRequest, resetBudgetLogState } from '../ai/aiBudget.js'
import { buildAiDashboard } from '../ai/aiDashboard.js'
import { __resetDbForTests } from '../db/index.js'

describe('AI budget follow-ups', () => {
  const ENV = [
    'AI_ENABLED',
    'OPENAI_ANSWER_PROVIDER',
    'AI_DAILY_REQUEST_LIMIT',
    'AI_HOURLY_REQUEST_LIMIT',
    'AI_DAILY_BUDGET_USD',
    'AI_DAILY_DOLLAR_LIMIT',
    'AI_HOURLY_DOLLAR_LIMIT',
    'AI_MAX_REQUEST_COST_USD',
    'API_RATE_LIMIT_SUMMARY_PER_MINUTE',
    'AI_MAINTENANCE_MODE',
    'DATABASE_PATH',
    CAMP_SCOUT_API_TOKEN_ENV,
  ]
  const prev = {}
  let dir

  beforeEach(() => {
    for (const name of ENV) prev[name] = process.env[name]
    for (const name of ENV) delete process.env[name]
    dir = mkdtempSync(join(tmpdir(), 'campscout-followups-'))
    process.env.DATABASE_PATH = join(dir, 'b.sqlite')
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.AI_ENABLED = 'true'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    process.env.API_RATE_LIMIT_SUMMARY_PER_MINUTE = '1000'
    __resetDbForTests(null)
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog()
    resetAiOperationsState()
    resetBudgetLogState()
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

  // The ops page reads "exceeded" from the same check that counts requests in flight, so near a
  // limit it can say "exceeded" while the recorded usage is still under it. The in-flight count
  // next to it explains why.
  describe('the ops status shows requests in flight', () => {
    it('reports none when nothing is being answered', () => {
      expect(getBudgetStatus().inFlight).toBe(0)
      expect(buildAiDashboard().budget.inFlight).toBe(0)
    })

    it('reports the number being answered, and drops it when they finish', () => {
      const first = reserveAiRequest()
      const second = reserveAiRequest()

      expect(getBudgetStatus().inFlight).toBe(2)
      expect(buildAiDashboard().budget.inFlight).toBe(2)

      first()
      expect(buildAiDashboard().budget.inFlight).toBe(1)
      second()
      expect(buildAiDashboard().budget.inFlight).toBe(0)
    })

    it('explains an "exceeded" that recorded usage alone does not', () => {
      process.env.AI_DAILY_REQUEST_LIMIT = '1'
      const release = reserveAiRequest()

      const { budget } = buildAiDashboard()

      expect(budget.usage.daily.requests).toBe(0)
      expect(budget.exceeded.exceeded).toBe(true)
      expect(budget.inFlight).toBe(1)
      release()
    })
  })

  describe('summary requests that arrive together', () => {
    let paidCalls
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

    function summarize() {
      const req = new EventEmitter()
      req.method = 'POST'
      req.url = SUMMARY_ROUTE_PATH
      req.headers = { authorization: 'Bearer test-api-token' }
      req.socket = { remoteAddress: '127.0.0.1' }
      queueMicrotask(() => {
        req.emit('data', Buffer.from(JSON.stringify({ campgroundId: 'yosemite-upper-pines', forceRegenerate: true }), 'utf8'))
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
      return createAskRouteMiddleware({ answerProvider: slowProvider })(req, res, jest.fn()).then(
        () => state.statusCode ?? 200,
      )
    }
    const settle = async () => {
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
    }

    beforeEach(() => {
      paidCalls = 0
      gate = new Promise((r) => {
        release = r
      })
    })
    afterEach(() => release())

    it('makes no more paid calls than the daily request limit when six arrive together', async () => {
      process.env.AI_DAILY_REQUEST_LIMIT = '2'

      const all = [1, 2, 3, 4, 5, 6].map(() => summarize())
      await settle()

      expect(paidCalls).toBe(2)
      expect(aiRequestsInFlight()).toBe(2)

      release()
      const statuses = await Promise.all(all)

      expect(statuses.filter((s) => s === 503)).toHaveLength(4)
      expect(statuses.filter((s) => s === 200)).toHaveLength(2)
      expect(paidCalls).toBe(2)
      expect(aiRequestsInFlight()).toBe(0)
    })
  })

  // `rejectedBeforeProvider` keeps a request out of the budget. It is only safe on a return that
  // comes before the paid call. This reads the handler source so a later early return that copies
  // the flag past the provider call fails here.
  describe('the "rejected before the provider" flag', () => {
    const read = (file) => readFileSync(join(process.cwd(), 'src/server', file), 'utf8')

    it.each([
      ['api/askHandler.ts', 'generateGroundedAnswer('],
      ['api/summaryHandler.ts', 'getCampgroundSummary('],
    ])('is set once in %s, before the provider call', (file, providerCall) => {
      const source = read(file)
      const sets = source.split('rejectedBeforeProvider: true').length - 1

      expect(sets).toBe(1)
      expect(source.indexOf(providerCall)).toBeGreaterThan(-1)
      expect(source.indexOf('rejectedBeforeProvider: true')).toBeLessThan(source.indexOf(providerCall))
    })

    it('is never set where a provider error becomes a response', () => {
      expect(read('openai/mapOpenAiHttpError.ts')).not.toContain('rejectedBeforeProvider')
    })
  })
})
