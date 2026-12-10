/** @jest-environment node */

import {
  API_ACCESS_NOT_CONFIGURED_MESSAGE,
  API_RATE_LIMIT_MESSAGE,
  API_UNAUTHORIZED_MESSAGE,
  CAMP_SCOUT_API_TOKEN_ENV,
  API_RATE_LIMIT_AUTH_FAILURES_ENV,
  checkRouteRateLimit,
  getRateLimitBucketCount,
  MAX_RATE_LIMIT_BUCKETS,
  registerAuthFailure,
  extractRequestApiToken,
  isApiAccessConfigured,
  resetRateLimitState,
  resolveClientIp,
  resolveProtectedAnswerProvider,
  tokensMatch,
  validateApiAccess,
} from './apiProtection.js'
import { ASK_ROUTE_PATH } from './askRoute.js'

describe('apiProtection', () => {
  const originalToken = process.env[CAMP_SCOUT_API_TOKEN_ENV]
  const originalProvider = process.env.OPENAI_ANSWER_PROVIDER

  beforeEach(() => {
    resetRateLimitState()
    process.env[CAMP_SCOUT_API_TOKEN_ENV] = 'test-api-token'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    process.env.AI_ENABLED = 'true'
  })

  afterEach(() => {
    resetRateLimitState()

    if (originalToken === undefined) {
      delete process.env[CAMP_SCOUT_API_TOKEN_ENV]
    } else {
      process.env[CAMP_SCOUT_API_TOKEN_ENV] = originalToken
    }

    if (originalProvider === undefined) {
      delete process.env.OPENAI_ANSWER_PROVIDER
    } else {
      process.env.OPENAI_ANSWER_PROVIDER = originalProvider
    }

    delete process.env.AI_ENABLED
  })

  it('detects whether API access is configured', () => {
    expect(isApiAccessConfigured()).toBe(true)

    delete process.env[CAMP_SCOUT_API_TOKEN_ENV]
    expect(isApiAccessConfigured()).toBe(false)
  })

  it('extracts bearer and custom header tokens', () => {
    expect(extractRequestApiToken({
      headers: { authorization: 'Bearer secret-token' },
    })).toBe('secret-token')

    expect(extractRequestApiToken({
      headers: { 'x-camp-scout-api-token': 'header-token' },
    })).toBe('header-token')
  })

  it('matches tokens using a timing-safe comparison', () => {
    expect(tokensMatch('same-token', 'same-token')).toBe(true)
    expect(tokensMatch('wrong-token', 'same-token')).toBe(false)
  })

  it('blocks access when the API token is not configured', () => {
    delete process.env[CAMP_SCOUT_API_TOKEN_ENV]

    const result = validateApiAccess({ headers: {} })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.statusCode).toBe(503)
      expect(result.body.error).toBe(API_ACCESS_NOT_CONFIGURED_MESSAGE)
    }
  })

  it('rejects missing or invalid API tokens', () => {
    const missing = validateApiAccess({ headers: {} })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.statusCode).toBe(401)
      expect(missing.body.error).toBe(API_UNAUTHORIZED_MESSAGE)
    }

    const invalid = validateApiAccess({
      headers: { authorization: 'Bearer wrong-token' },
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.statusCode).toBe(401)
    }
  })

  it('accepts a valid API token', () => {
    const result = validateApiAccess({
      headers: { authorization: 'Bearer test-api-token' },
    })

    expect(result).toEqual({ ok: true })
  })

  it('enforces per-IP/per-route rate limits', () => {
    process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '2'

    expect(checkRouteRateLimit(ASK_ROUTE_PATH, '127.0.0.1', 1_000).ok).toBe(true)
    expect(checkRouteRateLimit(ASK_ROUTE_PATH, '127.0.0.1', 1_001).ok).toBe(true)

    const limited = checkRouteRateLimit(ASK_ROUTE_PATH, '127.0.0.1', 1_002)
    expect(limited.ok).toBe(false)
    if (!limited.ok) {
      expect(limited.statusCode).toBe(429)
      expect(limited.body.error).toBe(API_RATE_LIMIT_MESSAGE)
    }
  })

  describe('registerAuthFailure', () => {
    afterEach(() => {
      delete process.env[API_RATE_LIMIT_AUTH_FAILURES_ENV]
    })

    it('allows 10 failures a minute per IP by default, then reports the limit', () => {
      for (let i = 0; i < 10; i += 1) {
        expect(registerAuthFailure('203.0.113.7', 1_000 + i)).toEqual({ limited: false })
      }
      expect(registerAuthFailure('203.0.113.7', 2_000)).toEqual({ limited: true })
      expect(registerAuthFailure('203.0.113.7', 59_000)).toEqual({ limited: true })
    })

    it('starts again when the minute is over', () => {
      for (let i = 0; i < 11; i += 1) registerAuthFailure('203.0.113.7', 1_000)
      expect(registerAuthFailure('203.0.113.7', 1_000 + 60_000)).toEqual({ limited: false })
    })

    it('counts each IP on its own', () => {
      for (let i = 0; i < 11; i += 1) registerAuthFailure('203.0.113.7', 1_000)
      expect(registerAuthFailure('203.0.113.8', 1_000)).toEqual({ limited: false })
    })

    it('does not use up the route limit of a caller with a valid token on the same IP', () => {
      process.env.API_RATE_LIMIT_ASK_PER_MINUTE = '2'
      for (let i = 0; i < 30; i += 1) registerAuthFailure('203.0.113.7', 1_000)

      expect(checkRouteRateLimit(ASK_ROUTE_PATH, '203.0.113.7', 1_000).ok).toBe(true)
      expect(checkRouteRateLimit(ASK_ROUTE_PATH, '203.0.113.7', 1_001).ok).toBe(true)
    })

    it('reads the limit from the environment', () => {
      process.env[API_RATE_LIMIT_AUTH_FAILURES_ENV] = '2'
      expect(registerAuthFailure('203.0.113.7', 1_000).limited).toBe(false)
      expect(registerAuthFailure('203.0.113.7', 1_000).limited).toBe(false)
      expect(registerAuthFailure('203.0.113.7', 1_000).limited).toBe(true)
    })
  })

  it('drops expired buckets so many one-off IPs cannot grow the table without bound', () => {
    for (let i = 0; i < MAX_RATE_LIMIT_BUCKETS; i += 1) registerAuthFailure(`ip-${i}`, 1_000)
    expect(getRateLimitBucketCount()).toBe(MAX_RATE_LIMIT_BUCKETS)

    registerAuthFailure('one-more', 1_000 + 61_000)

    expect(getRateLimitBucketCount()).toBe(1)
  })

  it('never holds more than the maximum number of buckets, even inside one minute', () => {
    for (let i = 0; i < MAX_RATE_LIMIT_BUCKETS + 50; i += 1) registerAuthFailure(`ip-${i}`, 1_000)

    expect(getRateLimitBucketCount()).toBeLessThanOrEqual(MAX_RATE_LIMIT_BUCKETS)
  })

  it('keeps OpenAI disabled until protected access is validated', () => {
    process.env.AI_ENABLED = 'true'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    expect(resolveProtectedAnswerProvider()).toBe('openai')

    process.env.OPENAI_ANSWER_PROVIDER = 'fake'
    expect(resolveProtectedAnswerProvider()).toBe('fake')
  })

  it('keeps OpenAI disabled when AI_ENABLED is false even with openai configured', () => {
    process.env.AI_ENABLED = 'false'
    process.env.OPENAI_ANSWER_PROVIDER = 'openai'
    expect(resolveProtectedAnswerProvider()).toBe('fake')
  })
})

describe('resolveClientIp (anti-spoof)', () => {
  const req = (headers) => ({ headers, socket: { remoteAddress: '10.0.0.1' } })

  it('prefers the un-spoofable Fly-Client-IP over X-Forwarded-For', () => {
    expect(
      resolveClientIp(req({ 'fly-client-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1' })),
    ).toBe('203.0.113.7')
  })

  it('uses the last X-Forwarded-For hop, not the client-controlled first entry', () => {
    // Attacker sets a fake first entry; trusted proxy appends the real IP last.
    expect(
      resolveClientIp(req({ 'x-forwarded-for': '9.9.9.9, 203.0.113.7' })),
    ).toBe('203.0.113.7')
  })

  it('falls back to x-real-ip then the socket address', () => {
    expect(resolveClientIp(req({ 'x-real-ip': '198.51.100.4' }))).toBe('198.51.100.4')
    expect(resolveClientIp(req({}))).toBe('10.0.0.1')
  })
})
