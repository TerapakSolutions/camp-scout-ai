/**
 * API access protection for /api/ask and /api/summary.
 * Requires an internal token and applies per-IP rate limits.
 */

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

import type { ApiErrorResponse } from '../../shared/types/api.js'
import { resolveAnswerProviderName, type AnswerProviderName } from '../openai/createAnswerProvider.js'
import { CLEAN_WHOLE_NUMBER, warnUnclearLimitSetting } from './requestGuardrails.js'

export const CAMP_SCOUT_API_TOKEN_ENV = 'CAMP_SCOUT_API_TOKEN'
export const API_RATE_LIMIT_ASK_ENV = 'API_RATE_LIMIT_ASK_PER_MINUTE'
export const API_RATE_LIMIT_SUMMARY_ENV = 'API_RATE_LIMIT_SUMMARY_PER_MINUTE'
export const API_TOKEN_HEADER = 'x-camp-scout-api-token'

export const API_ACCESS_NOT_CONFIGURED_MESSAGE =
  'AI API access is not configured. Contact the site administrator.'
export const API_UNAUTHORIZED_MESSAGE = 'Unauthorized.'
export const API_RATE_LIMIT_MESSAGE = 'Too many requests. Please try again later.'

const DEFAULT_ASK_RATE_LIMIT = 20
const DEFAULT_SUMMARY_RATE_LIMIT = 10
const DEFAULT_AUTH_FAILURE_RATE_LIMIT = 10
const RATE_LIMIT_WINDOW_MS = 60_000

interface RateLimitBucket {
  count: number
  resetAt: number
}

const rateLimitBuckets = new Map<string, RateLimitBucket>()

/**
 * Adds or replaces a bucket. The table is keyed by client IP, so it is bounded:
 * at the maximum, expired buckets go first, and if every bucket is still live
 * the table is cleared (per-IP limits mean little against that many IPs).
 */
function setRateLimitBucket(bucketKey: string, bucket: RateLimitBucket, now: number): void {
  if (!rateLimitBuckets.has(bucketKey) && rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
    for (const [key, existing] of rateLimitBuckets) {
      if (now >= existing.resetAt) rateLimitBuckets.delete(key)
    }
    if (rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) rateLimitBuckets.clear()
  }
  rateLimitBuckets.set(bucketKey, bucket)
}

export type ApiAccessFailure = {
  ok: false
  statusCode: number
  body: ApiErrorResponse
}

export type ApiAccessSuccess = { ok: true }

export type ApiAccessResult = ApiAccessSuccess | ApiAccessFailure

export function resolveConfiguredApiToken(): string | undefined {
  const token = process.env[CAMP_SCOUT_API_TOKEN_ENV]
  if (typeof token !== 'string') {
    return undefined
  }

  const trimmed = token.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function isApiAccessConfigured(): boolean {
  return Boolean(resolveConfiguredApiToken())
}

export function extractRequestApiToken(req: IncomingMessage): string | null {
  const authHeader = req.headers?.authorization ?? req.headers?.Authorization
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length).trim()
  }

  const customHeader = req.headers?.[API_TOKEN_HEADER] ?? req.headers?.[API_TOKEN_HEADER.toUpperCase()]
  if (typeof customHeader === 'string') {
    return customHeader.trim()
  }

  return null
}

export function tokensMatch(provided: string | null | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) {
    return false
  }

  const providedBuffer = Buffer.from(provided)
  const expectedBuffer = Buffer.from(expected)

  if (providedBuffer.length !== expectedBuffer.length) {
    return false
  }

  return timingSafeEqual(providedBuffer, expectedBuffer)
}

export function validateApiAccess(req: IncomingMessage): ApiAccessResult {
  const configuredToken = resolveConfiguredApiToken()

  if (!configuredToken) {
    return {
      ok: false,
      statusCode: 503,
      body: { error: API_ACCESS_NOT_CONFIGURED_MESSAGE },
    }
  }

  const providedToken = extractRequestApiToken(req)
  if (!tokensMatch(providedToken, configuredToken)) {
    return {
      ok: false,
      statusCode: 401,
      body: { error: API_UNAUTHORIZED_MESSAGE },
    }
  }

  return { ok: true }
}

export function resolveClientIp(req: IncomingMessage): string {
  // Fly's edge sets Fly-Client-IP to the true client address and strips any
  // client-supplied copy, so it cannot be spoofed. Prefer it — the first
  // X-Forwarded-For entry is attacker-controlled and would let a client mint
  // a fresh rate-limit bucket per request.
  const flyClientIp = req.headers?.['fly-client-ip']
  if (typeof flyClientIp === 'string' && flyClientIp.trim().length > 0) {
    return flyClientIp.trim()
  }

  const forwardedFor = req.headers?.['x-forwarded-for']
  if (typeof forwardedFor === 'string' && forwardedFor.trim().length > 0) {
    // Use the LAST hop (added by the nearest trusted proxy), never the
    // client-controlled first entry.
    const hops = forwardedFor.split(',').map((part) => part.trim()).filter(Boolean)
    if (hops.length > 0) {
      return hops[hops.length - 1]
    }
  }

  const realIp = req.headers?.['x-real-ip']
  if (typeof realIp === 'string' && realIp.trim().length > 0) {
    return realIp.trim()
  }

  return req.socket?.remoteAddress ?? 'unknown'
}

function resolveRateLimit(envName: string, defaultValue: number): number {
  const raw = (process.env[envName] ?? '').trim()
  const parsed = Number.parseInt(raw, 10)
  const result = Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue
  // The value read is kept as before; a setting that is not a clean whole number is warned about once.
  if (raw !== '' && (!CLEAN_WHOLE_NUMBER.test(raw) || !(parsed > 0))) {
    warnUnclearLimitSetting(envName, raw, result)
  }
  return result
}

export function resolveRouteRateLimit(route: string): number {
  if (route === '/api/summary') {
    return resolveRateLimit(API_RATE_LIMIT_SUMMARY_ENV, DEFAULT_SUMMARY_RATE_LIMIT)
  }

  return resolveRateLimit(API_RATE_LIMIT_ASK_ENV, DEFAULT_ASK_RATE_LIMIT)
}

export function checkRouteRateLimit(route: string, clientIp: string, now = Date.now()): ApiAccessResult {
  const maxRequests = resolveRouteRateLimit(route)
  const bucketKey = `${route}:${clientIp}`
  const bucket = rateLimitBuckets.get(bucketKey)

  if (!bucket || now >= bucket.resetAt) {
    setRateLimitBucket(bucketKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS }, now)
    return { ok: true }
  }

  if (bucket.count >= maxRequests) {
    return {
      ok: false,
      statusCode: 429,
      body: { error: API_RATE_LIMIT_MESSAGE },
    }
  }

  bucket.count += 1
  return { ok: true }
}

export function resolveProtectedAnswerProvider(): AnswerProviderName {
  return resolveAnswerProviderName(undefined, { protectedAccess: true })
}

export const API_RATE_LIMIT_AUTH_FAILURES_ENV = 'API_RATE_LIMIT_AUTH_FAILURES_PER_MINUTE'
export const MAX_RATE_LIMIT_BUCKETS = 10_000

export function getRateLimitBucketCount(): number {
  return rateLimitBuckets.size
}

function resolveAuthFailureLimit(): number {
  return resolveRateLimit(API_RATE_LIMIT_AUTH_FAILURES_ENV, DEFAULT_AUTH_FAILURE_RATE_LIMIT)
}

/**
 * Records one request refused for a missing or wrong API token and says whether
 * this IP is now over the per-minute limit. It has its own bucket, so failures
 * never use up the route limit of a caller on the same IP who has the token.
 */
export function registerAuthFailure(clientIp: string, now = Date.now()): { limited: boolean } {
  const bucketKey = `auth-failure:${clientIp}`
  const bucket = rateLimitBuckets.get(bucketKey)

  if (!bucket || now >= bucket.resetAt) {
    setRateLimitBucket(bucketKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS }, now)
    return { limited: false }
  }

  bucket.count += 1
  return { limited: bucket.count > resolveAuthFailureLimit() }
}

export function resetRateLimitState(): void {
  rateLimitBuckets.clear()
}
