/** @jest-environment node */

import { EventEmitter } from 'events'
import { fakeAnswerProvider } from '../openai/fakeAnswerProvider.js'
import {
  API_ACCESS_NOT_CONFIGURED_MESSAGE,
  API_RATE_LIMIT_AUTH_FAILURES_ENV,
  API_RATE_LIMIT_MESSAGE,
  API_UNAUTHORIZED_MESSAGE,
  CAMP_SCOUT_API_TOKEN_ENV,
  resetRateLimitState,
} from './apiProtection.js'
import {
  ASK_ROUTE_PATH,
  DONATE_ROUTE_PATH,
  HEALTH_ROUTE_PATH,
  HEALTH_READY_ROUTE_PATH,
  METRICS_ROUTE_PATH,
  AI_DASHBOARD_ROUTE_PATH,
  AI_AUDIT_ROUTE_PATH,
  AI_RECONCILIATION_ROUTE_PATH,
  RUNTIME_CONFIG_PATH,
  SUMMARY_ROUTE_PATH,
  createAskRouteMiddleware,
  readJsonRequestBody,
  sendJsonResponse,
} from './askRoute.js'
import { AI_MAINTENANCE_MODE_ENV } from '../ai/aiConfig.js'
import { getUsageSummary, resetAiUsageStore } from '../ai/aiUsageStore.js'
import { checkAiBudgetExceeded } from '../ai/aiBudget.js'
import { getBudgetUsage } from '../db/budgetRepository.js'
import { getAuditLogCount, resetAuditLog } from '../ai/aiAuditLog.js'
import { resetAiOperationsState } from '../ai/aiOperations.js'
import {
  INSUFFICIENT_CONTEXT_STATUS,
  SUCCESS_STATUS,
} from '../rag/groundedAnswerGenerator.js'
import { EMPTY_QUESTION_ERROR } from './askHandler.js'
import { DONATIONS_NOT_CONFIGURED_ERROR } from './donateHandler.js'
import { SESSION_COOKIE } from '../auth/cookies.js'
import { signSession } from '../auth/jwt.js'
import { MAINTAINER_EMAILS_ENV } from '../auth/maintainers.js'
import { __resetDbForTests } from '../db/index.js'

function createMockResponse() {
  /** @type {{ statusCode?: number, headers: Record<string, string>, body?: string, ended: boolean }} */
  const state = {
    headers: {},
    ended: false,
  }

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
    end(body) {
      state.body = body
      state.ended = true
    },
  }

  return { res, state }
}

function createMockRequest({
  method = 'POST',
  url = ASK_ROUTE_PATH,
  body = null,
  headers = { authorization: 'Bearer test-api-token' },
}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }

  queueMicrotask(() => {
    if (body === null) {
      req.emit('end')
      return
    }

    req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    req.emit('end')
  })

  return req
}

describe('readJsonRequestBody', () => {
  it('parses JSON request bodies', async () => {
    const req = createMockRequest({ body: { question: 'What are quiet hours?' } })
    await expect(readJsonRequestBody(req)).resolves.toEqual({ question: 'What are quiet hours?' })
  })

  it('returns null for empty bodies', async () => {
    const req = createMockRequest({ body: null })
    await expect(readJsonRequestBody(req)).resolves.toBeNull()
  })
})

describe('createAskRouteMiddleware', () => {
  beforeEach(() => {
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog('/tmp/camp-scout-ai-test-audit.jsonl')
    resetAiOperationsState()
    delete process.env[AI_MAINTENANCE_MODE_ENV]
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
  })

  it('handles POST /api/ask on the happy path', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      body: {
        question: 'What are the bear food storage rules?',
        campgroundId: 'yosemite-upper-pines',
      },
    })
    const { res, state } = createMockResponse()
    const next = jest.fn()

    await middleware(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(state.statusCode).toBe(200)
    expect(state.headers['content-type']).toBe('application/json; charset=utf-8')

    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.status).toBe(SUCCESS_STATUS)
    expect(payload.answer).toContain('Fake provider answer for:')
    expect(payload.citations.length).toBeGreaterThan(0)
  })

  it('blocks unauthenticated access to /api/ask', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      headers: {},
      body: { question: 'What are the bear food storage rules?' },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(401)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toBe(API_UNAUTHORIZED_MESSAGE)
    expect(payload.correlationId).toBeDefined()
  })

  it('blocks access when the API token is not configured', async () => {
    delete process.env[CAMP_SCOUT_API_TOKEN_ENV]

    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      body: { question: 'What are the bear food storage rules?' },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(503)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toBe(API_ACCESS_NOT_CONFIGURED_MESSAGE)
    expect(payload.correlationId).toBeDefined()
  })

  it('returns a validation error for an empty question', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ body: { question: '   ' } })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(400)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toBe(EMPTY_QUESTION_ERROR)
    expect(payload.correlationId).toBeDefined()
  })

  it('returns insufficient_context without crashing', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ body: { question: 'zzzznonexistenttopicqwerty' } })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(200)

    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.status).toBe(INSUFFICIENT_CONTEXT_STATUS)
    expect(payload.citations).toEqual([])
  })

  it('handles POST /api/donate without API token protection', async () => {
    delete process.env.STRIPE_SECRET_KEY
    delete process.env.STRIPE_PRICE_5

    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      url: DONATE_ROUTE_PATH,
      headers: {},
      body: { amount: 5 },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(503)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toBe(DONATIONS_NOT_CONFIGURED_ERROR)
    expect(payload.correlationId).toBeDefined()
  })

  it('returns validation error for invalid donation amount', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      url: DONATE_ROUTE_PATH,
      headers: {},
      body: { amount: 15 },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(400)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toContain('amount')
  })

  it('passes through unrelated routes', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ url: '/api/other', body: { question: 'ignored' } })
    const { res } = createMockResponse()
    const next = jest.fn()

    await middleware(req, res, next)

    expect(next).toHaveBeenCalledTimes(1)
  })

  it('handles GET /health', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ method: 'GET', url: HEALTH_ROUTE_PATH, body: null })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(200)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.status).toBe('ok')
    expect(payload.correlationId).toBeDefined()
    expect(state.headers['x-correlation-id']).toBeDefined()
  })

  it('handles POST /api/summary on the happy path', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      url: SUMMARY_ROUTE_PATH,
      body: { campgroundId: 'yosemite-upper-pines' },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(200)

    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.status).toBe(SUCCESS_STATUS)
    expect(payload.sections.overview.length).toBeGreaterThan(0)
    expect(payload.citations.length).toBeGreaterThan(0)
  })

  it('returns maintenance response when AI_MAINTENANCE_MODE is enabled', async () => {
    process.env[AI_MAINTENANCE_MODE_ENV] = 'true'

    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({
      body: { question: 'What are quiet hours?' },
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(503)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.error).toContain('maintenance')
  })
})

describe('AI budget: only requests that reach a handler count', () => {
  const prevEnv = {}
  const ENV_NAMES = ['AI_DAILY_REQUEST_LIMIT', 'API_RATE_LIMIT_ASK_PER_MINUTE', 'SESSION_SECRET', 'ALLOWED_EMAILS', MAINTAINER_EMAILS_ENV]
  const NO_TOKEN = {}
  const TOKEN_HEADER = { authorization: 'Bearer test-api-token' }
  const question = { question: 'What are the bear food storage rules?', campgroundId: 'yosemite-upper-pines' }

  beforeEach(() => {
    for (const name of ENV_NAMES) prevEnv[name] = process.env[name]
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog('/tmp/camp-scout-ai-test-audit.jsonl')
    resetAiOperationsState()
    delete process.env[AI_MAINTENANCE_MODE_ENV]
    delete process.env.ALLOWED_EMAILS
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.SESSION_SECRET = 'test-session-secret-at-least-16'
    process.env[MAINTAINER_EMAILS_ENV] = 'owner@example.com'
  })

  afterEach(() => {
    delete process.env[AI_MAINTENANCE_MODE_ENV]
    for (const name of ENV_NAMES) {
      if (prevEnv[name] === undefined) delete process.env[name]
      else process.env[name] = prevEnv[name]
    }
  })

  async function send(requestOptions) {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const { res, state } = createMockResponse()
    await middleware(createMockRequest(requestOptions), res, jest.fn())
    return state
  }

  const budgetedRequests = () => getBudgetUsage().daily.requests

  it('counts an answered request', async () => {
    const state = await send({ body: question })

    expect(state.statusCode).toBe(200)
    expect(budgetedRequests()).toBe(1)
    expect(getBudgetUsage().hourly.requests).toBe(1)
  })

  it('does not count /api/ask or /api/summary refused for a missing token', async () => {
    expect((await send({ body: question, headers: NO_TOKEN })).statusCode).toBe(401)
    expect((await send({ url: SUMMARY_ROUTE_PATH, body: question, headers: NO_TOKEN })).statusCode).toBe(401)

    expect(budgetedRequests()).toBe(0)
  })

  it.each([AI_DASHBOARD_ROUTE_PATH, AI_AUDIT_ROUTE_PATH, AI_RECONCILIATION_ROUTE_PATH])(
    'does not count a refused %s request',
    async (url) => {
      const outsider = signSession({ uid: 'u2', email: 'camper@example.com', name: 'Camper', picture: null })

      expect((await send({ method: 'GET', url, headers: NO_TOKEN })).statusCode).toBe(401)
      expect(
        (await send({ method: 'GET', url, headers: { ...TOKEN_HEADER, cookie: `${SESSION_COOKIE}=${outsider}` } })).statusCode,
      ).toBe(403)

      expect(budgetedRequests()).toBe(0)
    },
  )

  it('does not count a rate-limited request', async () => {
    process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '1'

    expect((await send({ body: question })).statusCode).toBe(200)
    expect((await send({ body: question })).statusCode).toBe(429)
    expect((await send({ body: question })).statusCode).toBe(429)

    expect(budgetedRequests()).toBe(1)
  })

  it('does not count a request refused for maintenance mode', async () => {
    process.env[AI_MAINTENANCE_MODE_ENV] = 'true'

    expect((await send({ body: question })).statusCode).toBe(503)

    expect(budgetedRequests()).toBe(0)
  })

  it('does not count a request whose body is not valid JSON', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = ASK_ROUTE_PATH
    req.headers = TOKEN_HEADER
    req.socket = { remoteAddress: '127.0.0.1' }
    queueMicrotask(() => {
      req.emit('data', Buffer.from('{not json', 'utf8'))
      req.emit('end')
    })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(400)
    expect(budgetedRequests()).toBe(0)
  })

  it('refused requests cannot use up a request limit', async () => {
    process.env.AI_DAILY_REQUEST_LIMIT = '3'

    for (let i = 0; i < 10; i += 1) {
      await send({ body: question, headers: NO_TOKEN })
      await send({ method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers: NO_TOKEN })
    }

    expect(checkAiBudgetExceeded().exceeded).toBe(false)

    for (let i = 0; i < 3; i += 1) await send({ body: question })
    expect(checkAiBudgetExceeded().exceeded).toBe(true)
  })

  it('still shows refused requests on the dashboard counters', async () => {
    await send({ body: question, headers: NO_TOKEN })
    await send({ method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers: NO_TOKEN })

    const summary = getUsageSummary()
    expect(summary.totalRequests).toBe(2)
    expect(summary.failedRequests).toBe(2)
  })
})

describe('requests with a missing or wrong token', () => {
  const ENV_NAMES = ['SESSION_SECRET', 'ALLOWED_EMAILS', MAINTAINER_EMAILS_ENV, API_RATE_LIMIT_AUTH_FAILURES_ENV]
  const prevEnv = {}
  const NO_TOKEN = {}
  const WRONG_TOKEN = { authorization: 'Bearer not-the-token' }
  const TOKEN_HEADER = { authorization: 'Bearer test-api-token' }
  const question = { question: 'What are the bear food storage rules?', campgroundId: 'yosemite-upper-pines' }

  beforeEach(() => {
    for (const name of ENV_NAMES) prevEnv[name] = process.env[name]
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog('/tmp/camp-scout-ai-test-audit.jsonl')
    resetAiOperationsState()
    delete process.env[AI_MAINTENANCE_MODE_ENV]
    delete process.env.ALLOWED_EMAILS
    delete process.env[API_RATE_LIMIT_AUTH_FAILURES_ENV]
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.SESSION_SECRET = 'test-session-secret-at-least-16'
    process.env[MAINTAINER_EMAILS_ENV] = 'owner@example.com'
  })

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (prevEnv[name] === undefined) delete process.env[name]
      else process.env[name] = prevEnv[name]
    }
  })

  async function send(requestOptions) {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const { res, state } = createMockResponse()
    await middleware(createMockRequest(requestOptions), res, jest.fn())
    return state
  }

  it.each([
    ['/api/ask, no token', { body: question, headers: NO_TOKEN }],
    ['/api/ask, wrong token', { body: question, headers: WRONG_TOKEN }],
    ['/api/summary, no token', { url: SUMMARY_ROUTE_PATH, body: question, headers: NO_TOKEN }],
    ['/api/ai/audit, no token', { method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers: NO_TOKEN }],
    ['/api/ai/dashboard, wrong token', { method: 'GET', url: AI_DASHBOARD_ROUTE_PATH, headers: WRONG_TOKEN }],
  ])('%s: refused with 401, kept out of the audit log, still on the dashboard counters', async (_name, request) => {
    const state = await send(request)

    expect(state.statusCode).toBe(401)
    expect(getAuditLogCount()).toBe(0)
    expect(getUsageSummary().totalRequests).toBe(1)
  })

  it('still writes an answered request to the audit log', async () => {
    expect((await send({ body: question })).statusCode).toBe(200)

    expect(getAuditLogCount()).toBe(1)
  })

  it('still keeps a signed-in non-maintainer ops refusal in the audit log', async () => {
    const outsider = signSession({ uid: 'u2', email: 'camper@example.com', name: 'Camper', picture: null })

    const state = await send({
      method: 'GET',
      url: AI_AUDIT_ROUTE_PATH,
      headers: { ...TOKEN_HEADER, cookie: `${SESSION_COOKIE}=${outsider}` },
    })

    expect(state.statusCode).toBe(403)
    expect(getAuditLogCount()).toBe(1)
  })

  it.each([
    ['/api/ask', { body: question, headers: NO_TOKEN }],
    ['/api/summary', { url: SUMMARY_ROUTE_PATH, body: question, headers: NO_TOKEN }],
    ['/api/ai/audit', { method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers: NO_TOKEN }],
    ['/metrics', { method: 'GET', url: METRICS_ROUTE_PATH, headers: NO_TOKEN }],
  ])('%s: after 10 failures in a minute the same IP gets 429', async (_name, request) => {
    for (let i = 0; i < 10; i += 1) expect((await send(request)).statusCode).toBe(401)

    const limited = await send(request)

    expect(limited.statusCode).toBe(429)
    expect(JSON.parse(limited.body)).toEqual(expect.objectContaining({ error: API_RATE_LIMIT_MESSAGE }))
  })

  it('counts failures across routes for one IP', async () => {
    for (let i = 0; i < 5; i += 1) await send({ body: question, headers: NO_TOKEN })
    for (let i = 0; i < 5; i += 1) await send({ method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers: NO_TOKEN })

    expect((await send({ url: SUMMARY_ROUTE_PATH, body: question, headers: NO_TOKEN })).statusCode).toBe(429)
  })

  it('stops recording once an IP is over the limit', async () => {
    for (let i = 0; i < 200; i += 1) await send({ body: question, headers: NO_TOKEN })

    expect(getUsageSummary().totalRequests).toBe(10)
    expect(getAuditLogCount()).toBe(0)
    expect(getBudgetUsage().daily.requests).toBe(0)
  })

  it('does not block a caller with the right token on an IP that is over the limit', async () => {
    for (let i = 0; i < 50; i += 1) await send({ body: question, headers: NO_TOKEN })

    expect((await send({ body: question })).statusCode).toBe(200)
  })

  it('does not count a signed-in ops refusal as a token failure', async () => {
    const outsider = signSession({ uid: 'u2', email: 'camper@example.com', name: 'Camper', picture: null })
    const headers = { ...TOKEN_HEADER, cookie: `${SESSION_COOKIE}=${outsider}` }

    for (let i = 0; i < 15; i += 1) {
      expect((await send({ method: 'GET', url: AI_AUDIT_ROUTE_PATH, headers })).statusCode).toBe(403)
    }
  })
})

describe('ops routes: /metrics and /api/ai/*', () => {
  const prevSecret = process.env.SESSION_SECRET
  const prevMaintainers = process.env[MAINTAINER_EMAILS_ENV]
  const prevAllowed = process.env.ALLOWED_EMAILS
  const maintainer = { uid: 'u1', email: 'owner@example.com', name: 'Owner', picture: null }
  const signedInUser = { uid: 'u2', email: 'camper@example.com', name: 'Camper', picture: null }
  const OPS_ROUTES = [
    METRICS_ROUTE_PATH,
    AI_DASHBOARD_ROUTE_PATH,
    AI_AUDIT_ROUTE_PATH,
    AI_RECONCILIATION_ROUTE_PATH,
    `${AI_RECONCILIATION_ROUTE_PATH}?format=csv`,
  ]
  const TOKEN_HEADER = { authorization: 'Bearer test-api-token' }

  beforeEach(() => {
    resetRateLimitState()
    resetAiUsageStore()
    resetAuditLog('/tmp/camp-scout-ai-test-audit.jsonl')
    resetAiOperationsState()
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.SESSION_SECRET = 'test-session-secret-at-least-16'
    process.env[MAINTAINER_EMAILS_ENV] = 'owner@example.com'
    // Open sign-in, as in production: any Google account passes the allow-list.
    delete process.env.ALLOWED_EMAILS
  })

  afterAll(() => {
    const restore = (name, value) => {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    restore('SESSION_SECRET', prevSecret)
    restore(MAINTAINER_EMAILS_ENV, prevMaintainers)
    restore('ALLOWED_EMAILS', prevAllowed)
  })

  async function fetchOps(url, headers) {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ method: 'GET', url, body: null, headers })
    const { res, state } = createMockResponse()
    const next = jest.fn()
    await middleware(req, res, next)
    expect(next).not.toHaveBeenCalled()
    return state
  }

  const cookieFor = (user, ttlSeconds) => ({
    cookie: `${SESSION_COOKIE}=${ttlSeconds === undefined ? signSession(user) : signSession(user, ttlSeconds)}`,
  })

  it('serves Prometheus metrics to a maintainer', async () => {
    const state = await fetchOps(METRICS_ROUTE_PATH, { ...TOKEN_HEADER, ...cookieFor(maintainer) })

    expect(state.statusCode).toBe(200)
    expect(state.headers['content-type']).toContain('text/plain')
    expect(state.body).toContain('ai_requests_total')
  })

  it('serves the AI dashboard to a maintainer', async () => {
    const state = await fetchOps(AI_DASHBOARD_ROUTE_PATH, { ...TOKEN_HEADER, ...cookieFor(maintainer) })

    expect(state.statusCode).toBe(200)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.spend).toBeDefined()
    expect(payload.monitoring).toBeDefined()
  })

  it('serves the audit log and the reconciliation report to a maintainer', async () => {
    const headers = { ...TOKEN_HEADER, ...cookieFor(maintainer) }

    const audit = await fetchOps(AI_AUDIT_ROUTE_PATH, headers)
    expect(audit.statusCode).toBe(200)
    expect(Array.isArray(JSON.parse(audit.body).entries)).toBe(true)

    const report = await fetchOps(AI_RECONCILIATION_ROUTE_PATH, headers)
    expect(report.statusCode).toBe(200)

    const csv = await fetchOps(`${AI_RECONCILIATION_ROUTE_PATH}?format=csv`, headers)
    expect(csv.statusCode).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
  })

  it.each(OPS_ROUTES)('%s refuses a signed-in user who is not a maintainer', async (url) => {
    const state = await fetchOps(url, { ...TOKEN_HEADER, ...cookieFor(signedInUser) })

    expect(state.statusCode).toBe(403)
    expect(JSON.parse(state.body)).toEqual(expect.objectContaining({ error: 'Forbidden.' }))
  })

  it.each(OPS_ROUTES)('%s refuses the API token alone, with no session', async (url) => {
    const state = await fetchOps(url, TOKEN_HEADER)

    expect(state.statusCode).toBe(401)
    expect(JSON.parse(state.body)).toEqual(expect.objectContaining({ error: API_UNAUTHORIZED_MESSAGE }))
  })

  it.each(OPS_ROUTES)('%s refuses a maintainer session without the API token', async (url) => {
    const state = await fetchOps(url, cookieFor(maintainer))

    expect(state.statusCode).toBe(401)
  })

  it.each(OPS_ROUTES)('%s refuses everyone when no maintainer list is set', async (url) => {
    delete process.env[MAINTAINER_EMAILS_ENV]

    const state = await fetchOps(url, { ...TOKEN_HEADER, ...cookieFor(maintainer) })

    expect(state.statusCode).toBe(403)
  })

  it('refuses an expired maintainer session', async () => {
    const state = await fetchOps(AI_AUDIT_ROUTE_PATH, { ...TOKEN_HEADER, ...cookieFor(maintainer, -60) })

    expect(state.statusCode).toBe(401)
  })

  it('refuses a maintainer session signed with a different secret', async () => {
    const headers = { ...TOKEN_HEADER, ...cookieFor(maintainer) }
    process.env.SESSION_SECRET = 'a-completely-different-secret-xx'

    const state = await fetchOps(AI_AUDIT_ROUTE_PATH, headers)

    expect(state.statusCode).toBe(401)
  })

  it('refuses a maintainer who is no longer on the sign-in allow-list', async () => {
    process.env.ALLOWED_EMAILS = 'someone-else@example.com'

    const state = await fetchOps(AI_AUDIT_ROUTE_PATH, { ...TOKEN_HEADER, ...cookieFor(maintainer) })

    expect(state.statusCode).toBe(401)
  })
})

describe('sendJsonResponse', () => {
  it('writes JSON responses with the expected content type', () => {
    const { res, state } = createMockResponse()

    sendJsonResponse(res, 201, { ok: true })

    expect(state.statusCode).toBe(201)
    expect(state.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(state.body).toBe('{"ok":true}')
    expect(state.ended).toBe(true)
  })
})

describe('runtime config script (/camp-scout-runtime.js)', () => {
  const TOKEN = 'test-api-token'
  const prevSecret = process.env.SESSION_SECRET
  const prevAllowed = process.env.ALLOWED_EMAILS
  const allowedUser = { uid: 'u1', email: 'steve@example.com', name: 'Steve', picture: null }

  beforeEach(() => {
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = TOKEN
    process.env.SESSION_SECRET = 'test-session-secret-at-least-16'
    process.env.ALLOWED_EMAILS = 'steve@example.com'
  })

  afterAll(() => {
    if (prevSecret === undefined) delete process.env.SESSION_SECRET
    else process.env.SESSION_SECRET = prevSecret
    if (prevAllowed === undefined) delete process.env.ALLOWED_EMAILS
    else process.env.ALLOWED_EMAILS = prevAllowed
  })

  async function fetchRuntime(headers = {}) {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ method: 'GET', url: RUNTIME_CONFIG_PATH, body: null, headers })
    const { res, state } = createMockResponse()
    await middleware(req, res, jest.fn())
    return state
  }

  function parseRuntime(body) {
    const prefix = 'window.__CAMP_SCOUT_RUNTIME__='
    expect(body.startsWith(prefix)).toBe(true)
    return JSON.parse(body.slice(prefix.length, -1))
  }

  it('serves no API token to an anonymous visitor', async () => {
    const state = await fetchRuntime({})

    expect(state.statusCode).toBe(200)
    expect(state.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(state.headers['cache-control']).toBe('no-store')
    expect(state.body).not.toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({ apiToken: null, user: null })
  })

  it('serves the API token to a signed-in, allow-listed user', async () => {
    const state = await fetchRuntime({ cookie: `${SESSION_COOKIE}=${signSession(allowedUser)}` })

    expect(state.headers['cache-control']).toBe('no-store')
    expect(state.body).toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({
      apiToken: TOKEN,
      user: { email: 'steve@example.com', name: 'Steve', picture: null },
    })
  })

  it('serves no API token for a forged/garbage session cookie', async () => {
    const state = await fetchRuntime({ cookie: `${SESSION_COOKIE}=not.a.jwt` })

    expect(state.body).not.toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({ apiToken: null, user: null })
  })

  it('serves no API token for a session signed with a different secret', async () => {
    const forged = signSession(allowedUser)
    process.env.SESSION_SECRET = 'a-completely-different-secret-xx'
    const state = await fetchRuntime({ cookie: `${SESSION_COOKIE}=${forged}` })

    expect(state.body).not.toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({ apiToken: null, user: null })
  })

  it('serves no API token for an expired session cookie', async () => {
    const expired = signSession(allowedUser, -60)
    const state = await fetchRuntime({ cookie: `${SESSION_COOKIE}=${expired}` })

    expect(state.body).not.toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({ apiToken: null, user: null })
  })

  it('serves no API token (and no user) for a valid session whose email is not allow-listed', async () => {
    const outsider = signSession({ uid: 'u2', email: 'stranger@example.com', name: 'X' })
    const state = await fetchRuntime({ cookie: `${SESSION_COOKIE}=${outsider}` })

    expect(state.body).not.toContain(TOKEN)
    expect(parseRuntime(state.body)).toEqual({ apiToken: null, user: null })
  })
})

describe('GET /health/ready', () => {
  it('passes the readiness verdict through: 503 with the body naming the failed check', async () => {
    const readiness = () => ({
      statusCode: 503,
      body: { status: 'not_ready', failed: ['db'], checks: { db: 'fail', watcher: 'ok' } },
    })
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider, readiness })
    const req = createMockRequest({ method: 'GET', url: HEALTH_READY_ROUTE_PATH, body: null })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(503)
    const payload = JSON.parse(state.body ?? '{}')
    expect(payload.status).toBe('not_ready')
    expect(payload.failed).toEqual(['db'])
    expect(state.headers['cache-control']).toBe('no-store')
  })

  it('is ready against a real (in-memory) DB with the watcher not configured', async () => {
    const prevPath = process.env.DATABASE_PATH
    const prevWatcher = process.env.WATCHER_ENABLED
    process.env.DATABASE_PATH = ':memory:'
    delete process.env.WATCHER_ENABLED
    __resetDbForTests(null)
    try {
      const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
      const req = createMockRequest({ method: 'GET', url: HEALTH_READY_ROUTE_PATH, body: null })
      const { res, state } = createMockResponse()

      await middleware(req, res, jest.fn())

      expect(state.statusCode).toBe(200)
      expect(JSON.parse(state.body ?? '{}')).toMatchObject({
        status: 'ready',
        checks: { db: 'ok', watcher: 'not_configured' },
      })
    } finally {
      __resetDbForTests(null)
      if (prevPath === undefined) delete process.env.DATABASE_PATH
      else process.env.DATABASE_PATH = prevPath
      if (prevWatcher !== undefined) process.env.WATCHER_ENABLED = prevWatcher
    }
  })

  it('rejects non-GET with 405', async () => {
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider })
    const req = createMockRequest({ method: 'POST', url: HEALTH_READY_ROUTE_PATH, body: null })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(405)
  })

  it('leaves /health (liveness) unchanged: still 200 even when readiness would fail', async () => {
    const readiness = () => ({
      statusCode: 503,
      body: { status: 'not_ready', failed: ['db'], checks: { db: 'fail', watcher: 'ok' } },
    })
    const middleware = createAskRouteMiddleware({ answerProvider: fakeAnswerProvider, readiness })
    const req = createMockRequest({ method: 'GET', url: HEALTH_ROUTE_PATH, body: null })
    const { res, state } = createMockResponse()

    await middleware(req, res, jest.fn())

    expect(state.statusCode).toBe(200)
  })
})
