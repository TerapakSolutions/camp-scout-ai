/**
 * HTTP routes for Camp Scout AI API endpoints.
 * Server-only; wired into Vite dev/preview servers via askApiPlugin.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

import { sql } from 'drizzle-orm'

import { buildAiDashboard } from '../ai/aiDashboard.js'
import { queryRecentAuditLog } from '../ai/aiAuditLog.js'
import { renderPrometheusMetrics } from '../ai/aiMetrics.js'
import {
  generateReconciliationReport,
  reconciliationReportToCsv,
} from '../ai/aiReconciliation.js'
import {
  checkAiEndpointAccess,
  extractTokenMetricsFromResponse,
  finalizeAiRequest,
  resolveAuthenticatedUser,
  resolveCorrelationId,
  resolveEffectiveProvider,
  setCorrelationIdHeader,
} from '../ai/aiOperations.js'
import { reserveAiRequest } from '../ai/aiBudget.js'
import type { AnswerProvider } from '../openai/answerProvider.js'
import type { AnswerProviderName } from '../openai/createAnswerProvider.js'
import {
  checkRouteRateLimit,
  resolveClientIp,
  resolveConfiguredApiToken,
  API_RATE_LIMIT_MESSAGE,
  API_UNAUTHORIZED_MESSAGE,
  registerAuthFailure,
  resolveProtectedAnswerProvider,
  validateApiAccess,
  type ApiAccessFailure,
} from './apiProtection.js'
import { handleAskRequest, INVALID_JSON_ERROR } from './askHandler.js'
import { handleDonateRequest } from './donateHandler.js'
import { handleSummaryRequest } from './summaryHandler.js'
import { parseCookies, SESSION_COOKIE } from '../auth/cookies.js'
import { isEmailAllowed } from '../auth/allowlist.js'
import { isMaintainerEmail } from '../auth/maintainers.js'
import { verifySession } from '../auth/jwt.js'
import { getDb } from '../db/index.js'
import { getWatcherStatus } from '../availability/scheduler.js'
import { evaluateReadiness, type ReadinessResult } from '../health/readiness.js'
import {
  JsonBodyReadTimeoutError,
  JsonBodyTooLargeError,
  resolveJsonBodyReadTimeoutMs,
  resolveMaxJsonBodyBytes,
} from './requestGuardrails.js'

export const ASK_ROUTE_PATH = '/api/ask'
export const SUMMARY_ROUTE_PATH = '/api/summary'
export const DONATE_ROUTE_PATH = '/api/donate'
export const HEALTH_ROUTE_PATH = '/health'
/** Readiness (DB + watcher); `/health` stays plain liveness. Fly checks both (fly.toml). */
export const HEALTH_READY_ROUTE_PATH = '/health/ready'
export const RUNTIME_CONFIG_PATH = '/camp-scout-runtime.js'
export const METRICS_ROUTE_PATH = '/metrics'
export const AI_DASHBOARD_ROUTE_PATH = '/api/ai/dashboard'
export const AI_AUDIT_ROUTE_PATH = '/api/ai/audit'
export const AI_RECONCILIATION_ROUTE_PATH = '/api/ai/reconciliation'

const PROTECTED_ROUTE_PATHS = new Set([ASK_ROUTE_PATH, SUMMARY_ROUTE_PATH])
export const OPS_FORBIDDEN_MESSAGE = 'Forbidden.'

const AI_OPS_ROUTE_PATHS = new Set([
  AI_DASHBOARD_ROUTE_PATH,
  AI_AUDIT_ROUTE_PATH,
  AI_RECONCILIATION_ROUTE_PATH,
])

export interface AskRouteMiddlewareOptions {
  answerProvider?: AnswerProvider
  provider?: AnswerProviderName
  reloadOpenAiEnv?: () => void
  skipApiProtection?: boolean
  protectedAccess?: boolean
  persistAudit?: boolean
  /** Override the readiness verdict (tests). Default: real DB + watcher state. */
  readiness?: () => ReadinessResult
}

/** Real readiness: open the DB and run a trivial query; read the in-process watcher state. */
export function evaluateServerReadiness(): ReadinessResult {
  return evaluateReadiness({
    checkDb: () => {
      getDb().get(sql`select 1`)
    },
    watcherEnabled: process.env.WATCHER_ENABLED === 'true',
    watcherStatus: getWatcherStatus,
  })
}

interface SendJsonResponseOptions {
  correlationId?: string
}

/**
 * Reads and parses a JSON request body.
 *
 * The whole body must arrive within `timeoutMs` (counted from the call, not from the last piece),
 * so a client cannot keep a request open by sending slowly. A paid AI request holds room in the
 * budget while its body is read, which is why this is bounded.
 */
export function readJsonRequestBody(
  req: IncomingMessage,
  options: { maxBytes?: number, timeoutMs?: number } = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? resolveMaxJsonBodyBytes()
  const timeoutMs = options.timeoutMs ?? resolveJsonBodyReadTimeoutMs()

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const timer = setTimeout(() => {
      finish(() => reject(new JsonBodyReadTimeoutError()))
    }, timeoutMs)

    /** Settle once, and never leave the timer running. */
    function finish(settle: () => void): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle()
    }

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      totalBytes += buffer.length

      if (totalBytes > maxBytes) {
        finish(() => reject(new JsonBodyTooLargeError()))
        req.destroy()
        return
      }

      chunks.push(buffer)
    })

    req.on('end', () => {
      finish(() => {
        const rawBody = Buffer.concat(chunks).toString('utf8').trim()

        if (rawBody.length === 0) {
          resolve(null)
          return
        }

        try {
          resolve(JSON.parse(rawBody))
        } catch (error) {
          reject(error)
        }
      })
    })

    req.on('error', (error) => finish(() => reject(error)))
    // The client went away before the body ended. Without this the read waits for the time limit.
    req.on('close', () => finish(() => reject(new Error('Request closed before the body ended.'))))
  })
}

export function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  options: SendJsonResponseOptions = {},
): void {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')

  if (options.correlationId) {
    setCorrelationIdHeader(res, options.correlationId)
  }

  const payload = options.correlationId && body && typeof body === 'object' && !Array.isArray(body)
    ? { ...body as Record<string, unknown>, correlationId: options.correlationId }
    : body

  res.end(JSON.stringify(payload))
}

export function sendRuntimeConfigScript(req: IncomingMessage, res: ServerResponse): void {
  // The API token is the server's shared secret for the AI + ops routes. Only a
  // signed-in, allow-listed user gets it — the same check as requireUser() /
  // /auth/me. Anonymous visitors only ever see the SignInGate, which needs
  // the runtime object to exist (hasRuntimeConfig) but not the token.
  const verified = verifySession(parseCookies(req)[SESSION_COOKIE])
  const session = verified && isEmailAllowed(verified.email) ? verified : null
  const user = session
    ? { email: session.email, name: session.name, picture: session.picture }
    : null
  const apiToken = session ? (resolveConfiguredApiToken() ?? null) : null

  res.statusCode = 200
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(`window.__CAMP_SCOUT_RUNTIME__=${JSON.stringify({ apiToken, user })};`)
}

function parseOptionalQueryInt(value: string | null): number | undefined {
  if (value === null || value === '') {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseOptionalQueryFloat(value: string | null): number | undefined {
  if (value === null || value === '') {
    return undefined
  }
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** An ops refusal. `tokenRefused` marks the ones made before any session was looked at. */
type OpsAccessResult = { ok: true } | (ApiAccessFailure & { tokenRefused?: boolean })

/**
 * A request refused for a missing or wrong API token can come from anyone, so
 * it is limited per IP and kept out of the audit log. Returns true when this IP
 * is over the limit: the caller then answers 429 and records nothing at all,
 * so a flood cannot grow memory, the audit file or the request log.
 * Only a 401 counts. A 503 ("token not configured") is our fault, not theirs.
 */
function isOverAuthFailureLimit(failure: ApiAccessFailure, clientIp: string): boolean {
  return failure.statusCode === 401 && registerAuthFailure(clientIp).limited
}

function sendAuthFailureLimited(res: ServerResponse, correlationId: string): void {
  sendJsonResponse(res, 429, { error: API_RATE_LIMIT_MESSAGE }, { correlationId })
}

/**
 * The ops routes show AI spend, usage totals and client IP addresses. The API token is
 * not enough: every signed-in user's page carries it (sendRuntimeConfigScript),
 * and sign-in is open to any Google account. So they also need a signed-in
 * session whose email is on MAINTAINER_EMAILS. No list means nobody.
 */
function validateOpsAccess(req: IncomingMessage): OpsAccessResult {
  const access = validateApiAccess(req)
  if (!access.ok) {
    return { ...(access as ApiAccessFailure), tokenRefused: true }
  }

  const verified = verifySession(parseCookies(req)[SESSION_COOKIE])
  if (!verified || !isEmailAllowed(verified.email)) {
    return { ok: false, statusCode: 401, body: { error: API_UNAUTHORIZED_MESSAGE } }
  }

  if (!isMaintainerEmail(verified.email)) {
    return { ok: false, statusCode: 403, body: { error: OPS_FORBIDDEN_MESSAGE } }
  }

  return { ok: true }
}

function handleOpsRoutes(req: IncomingMessage, res: ServerResponse, correlationId: string): boolean {
  const pathname = req.url?.split('?')[0] ?? ''

  if (pathname === METRICS_ROUTE_PATH) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      sendJsonResponse(res, 405, { error: 'Method not allowed. Use GET.' }, { correlationId })
      return true
    }

    // Metrics expose request/token/cost internals: maintainers only, like
    // the other AI-ops routes.
    const access = validateOpsAccess(req)
    if (!access.ok) {
      const failure = access as ApiAccessFailure & { tokenRefused?: boolean }
      if (failure.tokenRefused && isOverAuthFailureLimit(failure, resolveClientIp(req))) {
        sendAuthFailureLimited(res, correlationId)
        return true
      }
      sendJsonResponse(res, failure.statusCode, failure.body, { correlationId })
      return true
    }

    res.statusCode = 200
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
    setCorrelationIdHeader(res, correlationId)
    res.end(renderPrometheusMetrics())
    return true
  }

  if (!AI_OPS_ROUTE_PATHS.has(pathname)) {
    return false
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET')
    sendJsonResponse(res, 405, { error: 'Method not allowed. Use GET.' }, { correlationId })
    return true
  }

  const access = validateOpsAccess(req)
  if (!access.ok) {
    const failure = access as ApiAccessFailure & { tokenRefused?: boolean }
    const clientIp = resolveClientIp(req)
    if (failure.tokenRefused && isOverAuthFailureLimit(failure, clientIp)) {
      sendAuthFailureLimited(res, correlationId)
      return true
    }
    sendJsonResponse(res, failure.statusCode, failure.body, { correlationId })
    finalizeAiRequest({
      endpoint: pathname,
      correlationId,
      provider: 'none',
      latencyMs: 0,
      clientIp,
      authenticatedUser: resolveAuthenticatedUser(req),
      responseStatus: failure.statusCode,
      persistAudit: false,
      // A signed-in refusal (no session, not a maintainer) stays in the in-memory audit log.
      audit: failure.tokenRefused !== true,
      countsTowardBudget: false,
    })
    return true
  }

  if (pathname === AI_DASHBOARD_ROUTE_PATH) {
    sendJsonResponse(res, 200, buildAiDashboard(), { correlationId })
    return true
  }

  if (pathname === AI_AUDIT_ROUTE_PATH) {
    const url = new URL(req.url ?? '', 'http://localhost')
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10)
    sendJsonResponse(res, 200, {
      entries: queryRecentAuditLog(Number.isFinite(limit) ? limit : 50),
    }, { correlationId })
    return true
  }

  if (pathname === AI_RECONCILIATION_ROUTE_PATH) {
    const url = new URL(req.url ?? '', 'http://localhost')
    const format = url.searchParams.get('format')
    const report = generateReconciliationReport({
      openAiReportedRequests: parseOptionalQueryInt(url.searchParams.get('openaiRequests')),
      openAiReportedInputTokens: parseOptionalQueryInt(url.searchParams.get('openaiInputTokens')),
      openAiReportedOutputTokens: parseOptionalQueryInt(url.searchParams.get('openaiOutputTokens')),
      openAiReportedCostUsd: parseOptionalQueryFloat(url.searchParams.get('openaiCostUsd')),
    })

    if (format === 'csv') {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      setCorrelationIdHeader(res, correlationId)
      res.end(reconciliationReportToCsv(report))
      return true
    }

    sendJsonResponse(res, 200, report, { correlationId })
    return true
  }

  return false
}

/**
 * Answers 408 for a body that took too long. The rest of the body may still be on its way, so the
 * connection is closed after the answer instead of being reused.
 */
function sendBodyReadTimeout(res: ServerResponse, error: JsonBodyReadTimeoutError, correlationId: string): void {
  res.setHeader('Connection', 'close')
  sendJsonResponse(res, 408, { error: error.message }, { correlationId })
}

export function createAskRouteMiddleware(options: AskRouteMiddlewareOptions = {}) {
  return async function apiRouteMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> {
    const pathname = req.url?.split('?')[0] ?? ''
    const correlationId = resolveCorrelationId(req)
    const startedAt = Date.now()
    const clientIp = resolveClientIp(req)

    if (handleOpsRoutes(req, res, correlationId)) {
      return
    }

    if (pathname === HEALTH_ROUTE_PATH) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        sendJsonResponse(res, 405, { error: 'Method not allowed. Use GET.' }, { correlationId })
        return
      }

      sendJsonResponse(res, 200, { status: 'ok' }, { correlationId })
      return
    }

    if (pathname === HEALTH_READY_ROUTE_PATH) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        sendJsonResponse(res, 405, { error: 'Method not allowed. Use GET.' }, { correlationId })
        return
      }

      const verdict = (options.readiness ?? evaluateServerReadiness)()
      res.setHeader('Cache-Control', 'no-store')
      sendJsonResponse(res, verdict.statusCode, verdict.body, { correlationId })
      return
    }

    if (pathname === RUNTIME_CONFIG_PATH) {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        sendJsonResponse(res, 405, { error: 'Method not allowed. Use GET.' }, { correlationId })
        return
      }

      sendRuntimeConfigScript(req, res)
      return
    }

    if (pathname === DONATE_ROUTE_PATH) {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        sendJsonResponse(res, 405, { error: 'Method not allowed. Use POST.' }, { correlationId })
        return
      }

      const donateAccess = checkRouteRateLimit(DONATE_ROUTE_PATH, resolveClientIp(req))
      if (!donateAccess.ok) {
        const failure = donateAccess as ApiAccessFailure
        sendJsonResponse(res, failure.statusCode, failure.body, { correlationId })
        return
      }

      try {
        const body = await readJsonRequestBody(req)
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
        const response = await handleDonateRequest(body, { requestOrigin: origin })
        sendJsonResponse(res, response.statusCode, response.body, { correlationId })
      } catch (error) {
        if (error instanceof JsonBodyTooLargeError) {
          sendJsonResponse(res, 413, { error: error.message }, { correlationId })
          return
        }

        if (error instanceof JsonBodyReadTimeoutError) {
          sendBodyReadTimeout(res, error, correlationId)
          return
        }

        if (error instanceof SyntaxError) {
          sendJsonResponse(res, 400, { error: INVALID_JSON_ERROR }, { correlationId })
          return
        }

        sendJsonResponse(res, 500, { error: 'An unexpected error occurred.' }, { correlationId })
      }
      return
    }

    if (!PROTECTED_ROUTE_PATHS.has(pathname)) {
      next()
      return
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      sendJsonResponse(res, 405, { error: 'Method not allowed. Use POST.' }, { correlationId })
      return
    }

    if (!options.skipApiProtection) {
      const access = validateApiAccess(req)
      if (!access.ok) {
        const failure = access as ApiAccessFailure
        if (isOverAuthFailureLimit(failure, clientIp)) {
          sendAuthFailureLimited(res, correlationId)
          return
        }
        sendJsonResponse(res, failure.statusCode, failure.body, { correlationId })
        finalizeAiRequest({
          endpoint: pathname,
          correlationId,
          provider: 'none',
          latencyMs: Date.now() - startedAt,
          clientIp,
          authenticatedUser: resolveAuthenticatedUser(req),
          responseStatus: failure.statusCode,
          audit: false,
          countsTowardBudget: false,
        })
        return
      }

      const rateLimit = checkRouteRateLimit(pathname, clientIp)
      if (!rateLimit.ok) {
        const rateLimitFailure = rateLimit as ApiAccessFailure
        sendJsonResponse(res, rateLimitFailure.statusCode, rateLimitFailure.body, { correlationId })
        finalizeAiRequest({
          endpoint: pathname,
          correlationId,
          provider: 'none',
          latencyMs: Date.now() - startedAt,
          clientIp,
          authenticatedUser: resolveAuthenticatedUser(req),
          responseStatus: rateLimitFailure.statusCode,
          countsTowardBudget: false,
        })
        return
      }
    }

    const configuredProvider = options.skipApiProtection
      ? (options.provider ?? 'fake')
      : resolveProtectedAnswerProvider()
    const effectiveProvider = resolveEffectiveProvider(configuredProvider, {
      skipKillSwitch: options.skipApiProtection === true,
    })

    const accessCheck = checkAiEndpointAccess({
      endpoint: pathname,
      correlationId,
      wouldUseOpenAi: effectiveProvider === 'openai',
      skipMaintenanceCheck: options.skipApiProtection === true,
      skipBudgetCheck: options.skipApiProtection === true,
    })

    if (accessCheck.blocked) {
      sendJsonResponse(res, accessCheck.statusCode, accessCheck.body, { correlationId })
      finalizeAiRequest({
        endpoint: pathname,
        correlationId,
        provider: 'fake',
        latencyMs: Date.now() - startedAt,
        clientIp,
        authenticatedUser: resolveAuthenticatedUser(req),
        responseStatus: accessCheck.statusCode,
        countsTowardBudget: false,
      })
      return
    }

    // Hold room in the budget for this request until its usage is written. This runs in the same
    // turn as the check above, so requests that arrive together cannot all pass it.
    const releaseBudget =
      effectiveProvider === 'openai' && options.skipApiProtection !== true ? reserveAiRequest() : () => {}

    // False until the whole body has arrived. Before that no provider call can have been made.
    let bodyRead = false

    try {
      options.reloadOpenAiEnv?.()
      const body = await readJsonRequestBody(req)
      bodyRead = true
      const handlerOptions = {
        ...options,
        provider: effectiveProvider as AnswerProviderName,
        protectedAccess: options.skipApiProtection ? options.protectedAccess === true : true,
      }
      const response =
        pathname === SUMMARY_ROUTE_PATH
          ? await handleSummaryRequest(body, handlerOptions)
          : await handleAskRequest(body, handlerOptions)

      // A failed call can still be billed (Gemini thinking used the whole output budget and
      // returned no text): its usage arrives beside the body, so the budget counts the real cost.
      const tokenMetrics = response.billedUsage
        ? { ...extractTokenMetricsFromResponse(response.body), ...response.billedUsage }
        : extractTokenMetricsFromResponse(response.body)
      sendJsonResponse(res, response.statusCode, response.body, { correlationId })

      finalizeAiRequest({
        endpoint: pathname,
        correlationId,
        model: tokenMetrics.model,
        provider: effectiveProvider,
        promptTokenEstimate: tokenMetrics.inputTokens,
        completionTokens: tokenMetrics.outputTokens,
        latencyMs: Date.now() - startedAt,
        clientIp,
        authenticatedUser: resolveAuthenticatedUser(req),
        responseStatus: response.statusCode,
        cacheHit: tokenMetrics.cacheHit,
        persistAudit: options.persistAudit !== false,
        // An invalid request never reached the provider: it is logged and audited, not budgeted.
        countsTowardBudget: response.rejectedBeforeProvider !== true,
      })
    } catch (error) {
      if (error instanceof JsonBodyTooLargeError) {
        sendJsonResponse(res, 413, { error: error.message }, { correlationId })
        finalizeAiRequest({
          endpoint: pathname,
          correlationId,
          provider: effectiveProvider,
          latencyMs: Date.now() - startedAt,
          clientIp,
          authenticatedUser: resolveAuthenticatedUser(req),
          responseStatus: 413,
          countsTowardBudget: false,
        })
        return
      }

      if (error instanceof JsonBodyReadTimeoutError) {
        sendBodyReadTimeout(res, error, correlationId)
        finalizeAiRequest({
          endpoint: pathname,
          correlationId,
          provider: effectiveProvider,
          latencyMs: Date.now() - startedAt,
          clientIp,
          authenticatedUser: resolveAuthenticatedUser(req),
          responseStatus: 408,
          countsTowardBudget: false,
        })
        return
      }

      if (error instanceof SyntaxError) {
        sendJsonResponse(res, 400, { error: INVALID_JSON_ERROR }, { correlationId })
        finalizeAiRequest({
          endpoint: pathname,
          correlationId,
          provider: effectiveProvider,
          latencyMs: Date.now() - startedAt,
          clientIp,
          authenticatedUser: resolveAuthenticatedUser(req),
          responseStatus: 400,
          countsTowardBudget: false,
        })
        return
      }

      sendJsonResponse(res, 500, { error: 'An unexpected error occurred.' }, { correlationId })
      finalizeAiRequest({
        endpoint: pathname,
        correlationId,
        provider: effectiveProvider,
        latencyMs: Date.now() - startedAt,
        clientIp,
        authenticatedUser: resolveAuthenticatedUser(req),
        responseStatus: 500,
        // A failure while the body was still arriving (the client hung up, for example) made no
        // provider call. A failure after that may have, so it still counts.
        countsTowardBudget: bodyRead,
      })
    } finally {
      releaseBudget()
    }
  }
}
