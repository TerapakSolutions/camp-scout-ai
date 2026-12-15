/**
 * AI operations configuration from environment variables.
 * Server-only; never import from React client code.
 */

import { CLEAN_DECIMAL, warnUnclearLimitSetting } from '../api/requestGuardrails.js'

export const AI_ENABLED_ENV = 'AI_ENABLED'
export const AI_MAINTENANCE_MODE_ENV = 'AI_MAINTENANCE_MODE'

export const AI_DAILY_REQUEST_LIMIT_ENV = 'AI_DAILY_REQUEST_LIMIT'
export const AI_DAILY_INPUT_TOKEN_LIMIT_ENV = 'AI_DAILY_INPUT_TOKEN_LIMIT'
export const AI_DAILY_OUTPUT_TOKEN_LIMIT_ENV = 'AI_DAILY_OUTPUT_TOKEN_LIMIT'
export const AI_DAILY_DOLLAR_LIMIT_ENV = 'AI_DAILY_DOLLAR_LIMIT'
export const AI_DAILY_BUDGET_USD_ENV = 'AI_DAILY_BUDGET_USD'

export const AI_MAX_PROMPT_TOKENS_ENV = 'AI_MAX_PROMPT_TOKENS'
export const AI_MAX_REQUEST_COST_USD_ENV = 'AI_MAX_REQUEST_COST_USD'
export const AI_SLOW_REQUEST_MS_ENV = 'AI_SLOW_REQUEST_MS'

export const AI_HOURLY_REQUEST_LIMIT_ENV = 'AI_HOURLY_REQUEST_LIMIT'
export const AI_HOURLY_TOKEN_LIMIT_ENV = 'AI_HOURLY_TOKEN_LIMIT'
export const AI_HOURLY_DOLLAR_LIMIT_ENV = 'AI_HOURLY_DOLLAR_LIMIT'

export const AI_AUDIT_LOG_PATH_ENV = 'AI_AUDIT_LOG_PATH'
export const AI_AUDIT_LOG_RETENTION_DAYS_ENV = 'AI_AUDIT_LOG_RETENTION_DAYS'
export const AI_AUDIT_LOG_MAX_ENTRIES_ENV = 'AI_AUDIT_LOG_MAX_ENTRIES'

export const AI_COST_ALERT_WEBHOOK_URL_ENV = 'AI_COST_ALERT_WEBHOOK_URL'
export const AI_COST_ALERT_EMAIL_ENV = 'AI_COST_ALERT_EMAIL'

export const AI_MAINTENANCE_MESSAGE =
  'AI services are temporarily unavailable for maintenance. Please try again later.'
export const AI_BUDGET_EXCEEDED_MESSAGE =
  'AI usage budget has been exceeded. Service will resume when the budget resets.'
export const AI_DISABLED_MESSAGE = 'AI is globally disabled. Using fake provider only.'

const DEFAULT_AUDIT_LOG_PATH = '.ai-audit/audit-log.jsonl'
const DEFAULT_AUDIT_RETENTION_DAYS = 30
const DEFAULT_AUDIT_MAX_ENTRIES = 10_000

/**
 * Parses a boolean environment variable.
 * @param {string | undefined} value
 * @param {boolean} defaultValue
 * @returns {boolean}
 */
export function parseBooleanEnv(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue
  }

  const normalized = String(value).trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false
  }

  return defaultValue
}

/**
 * Parses a positive integer limit from env, returning undefined when unset.
 * @param {string | undefined} value
 * @param {string} [envName] the setting's name; when given, a value that is not a clean number is warned about
 * @param {string} [unreadable] what is used when nothing can be read (for the warning)
 * @returns {number | undefined}
 */
export function parseOptionalLimit(value, envName, unreadable = 'no limit') {
  if (value === undefined || value === null || value === '') {
    return undefined
  }

  const parsed = Number.parseFloat(value)
  const result = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  // The value read is kept exactly as before (a live cap must not move); a value that is not a clean
  // number is now said out loud, once, with what is used instead.
  const raw = String(value).trim()
  if (envName && raw !== '' && !CLEAN_DECIMAL.test(raw)) {
    warnUnclearLimitSetting(envName, raw, result ?? unreadable)
  } else if (envName && result === undefined && raw !== '') {
    warnUnclearLimitSetting(envName, raw, unreadable)
  }
  return result
}

/**
 * @returns {boolean}
 */
export function isAiEnabled() {
  return parseBooleanEnv(process.env[AI_ENABLED_ENV], false)
}

/**
 * @returns {boolean}
 */
export function isAiMaintenanceMode() {
  return parseBooleanEnv(process.env[AI_MAINTENANCE_MODE_ENV], false)
}

/**
 * @returns {{
 *   dailyRequestLimit?: number,
 *   dailyInputTokenLimit?: number,
 *   dailyOutputTokenLimit?: number,
 *   dailyDollarLimit?: number,
 *   hourlyRequestLimit?: number,
 *   hourlyTokenLimit?: number,
 *   hourlyDollarLimit?: number,
 * }}
 */
// Fail-closed default so AI spend is always capped even if no budget env is
// set. Overridable via AI_DAILY_BUDGET_USD / AI_DAILY_DOLLAR_LIMIT.
export const DEFAULT_DAILY_DOLLAR_LIMIT = 5

export function resolveAiBudgetLimits() {
  const dailyBudgetUsd = parseOptionalLimit(process.env[AI_DAILY_BUDGET_USD_ENV], AI_DAILY_BUDGET_USD_ENV, 'next setting or default')
    ?? parseOptionalLimit(process.env[AI_DAILY_DOLLAR_LIMIT_ENV], AI_DAILY_DOLLAR_LIMIT_ENV, 'next setting or default')
    ?? DEFAULT_DAILY_DOLLAR_LIMIT

  return {
    dailyRequestLimit: parseOptionalLimit(process.env[AI_DAILY_REQUEST_LIMIT_ENV], AI_DAILY_REQUEST_LIMIT_ENV),
    dailyInputTokenLimit: parseOptionalLimit(process.env[AI_DAILY_INPUT_TOKEN_LIMIT_ENV], AI_DAILY_INPUT_TOKEN_LIMIT_ENV),
    dailyOutputTokenLimit: parseOptionalLimit(process.env[AI_DAILY_OUTPUT_TOKEN_LIMIT_ENV], AI_DAILY_OUTPUT_TOKEN_LIMIT_ENV),
    dailyDollarLimit: dailyBudgetUsd,
    hourlyRequestLimit: parseOptionalLimit(process.env[AI_HOURLY_REQUEST_LIMIT_ENV], AI_HOURLY_REQUEST_LIMIT_ENV),
    hourlyTokenLimit: parseOptionalLimit(process.env[AI_HOURLY_TOKEN_LIMIT_ENV], AI_HOURLY_TOKEN_LIMIT_ENV),
    hourlyDollarLimit: parseOptionalLimit(process.env[AI_HOURLY_DOLLAR_LIMIT_ENV], AI_HOURLY_DOLLAR_LIMIT_ENV),
  }
}

/**
 * @returns {number | undefined}
 */
export function resolveMaxPromptTokensThreshold() {
  return parseOptionalLimit(process.env[AI_MAX_PROMPT_TOKENS_ENV], AI_MAX_PROMPT_TOKENS_ENV)
}

/**
 * @returns {number | undefined}
 */
export function resolveMaxRequestCostThreshold() {
  return parseOptionalLimit(process.env[AI_MAX_REQUEST_COST_USD_ENV], AI_MAX_REQUEST_COST_USD_ENV)
}

/**
 * @returns {number | undefined}
 */
export function resolveSlowRequestMsThreshold() {
  return parseOptionalLimit(process.env[AI_SLOW_REQUEST_MS_ENV], AI_SLOW_REQUEST_MS_ENV)
}

/**
 * @returns {string}
 */
export function resolveAuditLogPath() {
  const configured = process.env[AI_AUDIT_LOG_PATH_ENV]
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured.trim()
  }
  return DEFAULT_AUDIT_LOG_PATH
}

/**
 * @returns {number}
 */
export function resolveAuditLogRetentionDays() {
  const parsed = Number.parseInt(process.env[AI_AUDIT_LOG_RETENTION_DAYS_ENV] ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AUDIT_RETENTION_DAYS
}

/**
 * Most entries the audit log keeps, in memory and (within a factor of two) on disk.
 * @returns {number}
 */
export function resolveAuditLogMaxEntries() {
  const parsed = Number.parseInt(process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV] ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AUDIT_MAX_ENTRIES
}

/**
 * Cost alert thresholds as fractions (0.5 = 50%).
 * @returns {number[]}
 */
export function resolveCostAlertThresholds() {
  return [0.5, 0.75, 0.9, 1.0]
}
