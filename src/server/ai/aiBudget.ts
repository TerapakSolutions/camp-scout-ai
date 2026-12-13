/**
 * Daily and hourly AI budget enforcement.
 */

import { resolveAiBudgetLimits, resolveMaxRequestCostThreshold } from './aiConfig.js'
import { getBudgetUsage } from '../db/budgetRepository.js'

/** @type {Set<string>} */
const loggedBudgetExceededKeys = new Set()

/**
 * Paid requests that have passed the budget check and have not written their usage yet.
 *
 * Usage is written when an answer comes back. Without this count, requests that arrive together
 * all see the same "under the limit" and all make a paid call. Each one counts as one request,
 * and as the most one request may cost (AI_MAX_REQUEST_COST_USD; nothing if that is not set).
 * Token limits are not held for: what a request will use is not known until it answers.
 *
 * In memory, per process: the app runs as one process.
 */
let inFlight = 0

/**
 * Count one paid request as in flight. Call it in the same turn as the budget check, with no
 * `await` between them. Returns the function that gives the room back; calling it twice is safe.
 * @returns {() => void}
 */
export function reserveAiRequest() {
  inFlight += 1
  let released = false
  return () => {
    if (released) return
    released = true
    inFlight -= 1
  }
}

/** Paid requests in flight now (for tests and the dashboard). */
export function aiRequestsInFlight() {
  return inFlight
}

/**
 * Checks whether any configured budget limit has been exceeded.
 * @param {Date} [now]
 * @returns {{ exceeded: boolean, reason?: string, window?: 'daily' | 'hourly' }}
 */
export function checkAiBudgetExceeded(now = new Date()) {
  const limits = resolveAiBudgetLimits()

  let usage
  try {
    usage = getBudgetUsage(now)
  } catch (error) {
    // Fail closed: if the durable budget can't be read, block rather than
    // risk uncapped spend on an unreadable ledger.
    process.stderr.write(
      `[ai-budget] usage read failed — failing closed: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    )
    return {
      exceeded: true,
      reason: 'AI budget ledger unavailable (failing closed)',
      window: 'daily',
    }
  }

  const heldCostUsd = inFlight * (resolveMaxRequestCostThreshold() ?? 0)

  const dailyChecks = [
    { limit: limits.dailyRequestLimit, used: usage.daily.requests + inFlight, label: 'daily request limit' },
    { limit: limits.dailyInputTokenLimit, used: usage.daily.inputTokens, label: 'daily input token limit' },
    { limit: limits.dailyOutputTokenLimit, used: usage.daily.outputTokens, label: 'daily output token limit' },
    { limit: limits.dailyDollarLimit, used: usage.daily.estimatedCostUsd + heldCostUsd, label: 'daily dollar limit' },
  ]

  for (const check of dailyChecks) {
    if (check.limit !== undefined && check.used >= check.limit) {
      return {
        exceeded: true,
        reason: `AI ${check.label} exceeded (${check.used} >= ${check.limit})`,
        window: 'daily',
      }
    }
  }

  const hourlyTokenTotal = usage.hourly.inputTokens + usage.hourly.outputTokens

  const hourlyChecks = [
    { limit: limits.hourlyRequestLimit, used: usage.hourly.requests + inFlight, label: 'hourly request limit' },
    { limit: limits.hourlyTokenLimit, used: hourlyTokenTotal, label: 'hourly token limit' },
    { limit: limits.hourlyDollarLimit, used: usage.hourly.estimatedCostUsd + heldCostUsd, label: 'hourly dollar limit' },
  ]

  for (const check of hourlyChecks) {
    if (check.limit !== undefined && check.used >= check.limit) {
      return {
        exceeded: true,
        reason: `AI ${check.label} exceeded (${check.used} >= ${check.limit})`,
        window: 'hourly',
      }
    }
  }

  return { exceeded: false }
}

/**
 * Logs budget exceeded once per window/reason combination.
 * @param {string} reason
 * @param {string} correlationId
 */
export function logBudgetExceeded(reason, correlationId) {
  const logKey = `${reason}:${new Date().toISOString().slice(0, 13)}`
  if (loggedBudgetExceededKeys.has(logKey)) {
    return
  }

  loggedBudgetExceededKeys.add(logKey)
  process.stderr.write(`[AI budget exceeded] ${JSON.stringify({ reason, correlationId })}\n`)
}

/**
 * Clears budget log deduplication state (for tests).
 */
export function resetBudgetLogState() {
  loggedBudgetExceededKeys.clear()
  inFlight = 0
}

/**
 * `exceeded` counts requests in flight, so it can be true while `usage` is still under a limit.
 * `inFlight` is returned beside it so the ops page can show why.
 * @param {Date} [now]
 * @returns {{
 *   limits: ReturnType<typeof resolveAiBudgetLimits>,
 *   usage: ReturnType<typeof getBudgetUsage>,
 *   exceeded: ReturnType<typeof checkAiBudgetExceeded>,
 *   inFlight: number,
 * }}
 */
export function getBudgetStatus(now = new Date()) {
  return {
    limits: resolveAiBudgetLimits(),
    usage: getBudgetUsage(now),
    exceeded: checkAiBudgetExceeded(now),
    inFlight,
  }
}
