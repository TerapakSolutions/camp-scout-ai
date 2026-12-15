/**
 * Request body guardrails for protected AI API routes.
 */

import type { ApiErrorResponse } from '../../shared/types/api.js'

export const API_MAX_QUESTION_LENGTH_ENV = 'API_MAX_QUESTION_LENGTH'
export const API_MAX_TOP_DOCUMENT_COUNT_ENV = 'API_MAX_TOP_DOCUMENT_COUNT'
export const API_MAX_CAMPGROUND_ID_LENGTH_ENV = 'API_MAX_CAMPGROUND_ID_LENGTH'
export const API_MAX_JSON_BODY_BYTES_ENV = 'API_MAX_JSON_BODY_BYTES'
export const API_JSON_BODY_READ_TIMEOUT_MS_ENV = 'API_JSON_BODY_READ_TIMEOUT_MS'

export const DEFAULT_MAX_QUESTION_LENGTH = 500
export const DEFAULT_MAX_TOP_DOCUMENT_COUNT = 5
export const DEFAULT_MAX_CAMPGROUND_ID_LENGTH = 100
export const DEFAULT_MAX_JSON_BODY_BYTES = 16_384
/** The whole body (at most 16 KB by default) must arrive within this long. */
export const DEFAULT_JSON_BODY_READ_TIMEOUT_MS = 10_000
/**
 * The longest limit that is honored (Node's own request limit). It also keeps the value far below
 * 2^31-1 ms, above which setTimeout fires after 1 ms.
 */
export const MAX_JSON_BODY_READ_TIMEOUT_MS = 300_000

export const QUESTION_TOO_LONG_ERROR = 'question exceeds the maximum allowed length.'
export const TOP_DOCUMENT_COUNT_INVALID_ERROR =
  'topDocumentCount must be a positive integer within the allowed limit.'
export const PROBE_PATTERN_DETECTED_ERROR = 'Request rejected due to invalid input.'
export const CAMPGROUND_ID_TOO_LONG_ERROR = 'campgroundId exceeds the maximum allowed length.'
export const CAMPGROUND_ID_INVALID_ERROR = 'campgroundId contains invalid characters.'
export const JSON_BODY_TOO_LARGE_ERROR = 'Request body is too large.'
export const JSON_BODY_READ_TIMEOUT_ERROR = 'Request body took too long to arrive.'

const PROBE_PATTERNS = [
  /(.)\1{49,}/,
  /\b(load\s*test|loadtest|artillery|apachebench|hey\.load|k6-|siege)\b/i,
  /ignore (all )?(previous|prior) instructions/i,
  /\b(system|assistant)\s*:\s*/i,
  /\bunion\b.+\bselect\b/i,
  /\bdrop\s+table\b/i,
  /[\x00-\x08\x0b\x0c\x0e-\x1f]/,
]

export type GuardrailFailure = {
  ok: false
  statusCode: number
  body: ApiErrorResponse
}

export type GuardrailSuccess = { ok: true }

export type GuardrailResult = GuardrailSuccess | GuardrailFailure

/**
 * A setting counts only when the whole value is a positive whole number written in digits.
 * Anything else is a mistake and gives the default. `parseInt` must not be used here: it keeps the
 * digits before the first other character, so "1e9" read as 1 and "10s" as 10, and a limit of 1
 * (1 ms to send a body, or a 1-byte body) refuses every request.
 */
function resolvePositiveIntEnv(envName: string, defaultValue: number): number {
  const raw = (process.env[envName] ?? '').trim()
  // Unset (or only spaces) is the normal case: the default, silently.
  if (raw === '') return defaultValue
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  warnIgnoredSetting(envName, raw, defaultValue)
  return defaultValue
}

/** Settings already warned about, as `name=value`. The readers run on every request. */
const warnedIgnoredSettings = new Set<string>()
const MAX_LOGGED_SETTING_CHARS = 40

/**
 * A setting that is set but cannot be read gives the default, which can be LARGER than intended
 * (`API_MAX_JSON_BODY_BYTES=1024b` gives 16 384). Say so once per setting and value, so a typo shows
 * in the logs instead of quietly changing a limit.
 */
function warnIgnoredSetting(envName: string, raw: string, defaultValue: number): void {
  writeSettingWarning(envName, raw, { reason: 'limit_setting_ignored', usingDefault: defaultValue })
}

/** One `[settings warn]` line per setting and value, whatever the reason. */
function writeSettingWarning(envName: string, raw: string, fields: Record<string, unknown>): void {
  const key = `${envName}=${raw}`
  if (warnedIgnoredSettings.has(key)) return
  warnedIgnoredSettings.add(key)
  const value = raw.length > MAX_LOGGED_SETTING_CHARS ? `${raw.slice(0, MAX_LOGGED_SETTING_CHARS)}…` : raw
  const { reason, ...rest } = fields
  process.stderr.write(
    `[settings warn] ${JSON.stringify({ level: 'warning', reason, setting: envName, value, ...rest })}\n`,
  )
}

/**
 * A spend or limit setting that is set but is not a clean number: say what is used instead, once per
 * setting and value. `using` is the number in use, or a phrase ("no limit", "default", ...).
 */
export function warnUnclearLimitSetting(envName: string, raw: string, using: number | string): void {
  writeSettingWarning(envName, raw, { reason: 'limit_setting_unclear', using })
}

/** A whole number with no sign, unit or spaces inside, such as `2500`. */
export const CLEAN_WHOLE_NUMBER = /^\d+$/
/** A plain decimal with no sign, unit or spaces inside, such as `1.00` or `0.01`. */
export const CLEAN_DECIMAL = /^\d+(\.\d+)?$/

/** Tests only: forget which settings were warned about. */
export function __resetIgnoredSettingWarningsForTests(): void {
  warnedIgnoredSettings.clear()
}

export function resolveMaxQuestionLength(): number {
  return resolvePositiveIntEnv(API_MAX_QUESTION_LENGTH_ENV, DEFAULT_MAX_QUESTION_LENGTH)
}

export function resolveMaxTopDocumentCount(): number {
  return resolvePositiveIntEnv(API_MAX_TOP_DOCUMENT_COUNT_ENV, DEFAULT_MAX_TOP_DOCUMENT_COUNT)
}

export function resolveMaxCampgroundIdLength(): number {
  return resolvePositiveIntEnv(API_MAX_CAMPGROUND_ID_LENGTH_ENV, DEFAULT_MAX_CAMPGROUND_ID_LENGTH)
}

export function resolveMaxJsonBodyBytes(): number {
  return resolvePositiveIntEnv(API_MAX_JSON_BODY_BYTES_ENV, DEFAULT_MAX_JSON_BODY_BYTES)
}

/**
 * The size limit for one read. A limit handed to the reader is used only when it is a positive
 * finite number; otherwise the setting is. The reader refuses a body when `totalBytes > maxBytes`,
 * and that is never true for NaN, so a NaN limit would read a body of any size.
 */
export function jsonBodyMaxBytesFor(requested: unknown): number {
  const usable = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
  return usable ? requested : resolveMaxJsonBodyBytes()
}

export function resolveJsonBodyReadTimeoutMs(): number {
  const setting = resolvePositiveIntEnv(API_JSON_BODY_READ_TIMEOUT_MS_ENV, DEFAULT_JSON_BODY_READ_TIMEOUT_MS)
  if (setting > MAX_JSON_BODY_READ_TIMEOUT_MS) {
    // The limit set is not the limit used: say so once, like an ignored setting.
    writeSettingWarning(
      API_JSON_BODY_READ_TIMEOUT_MS_ENV,
      (process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] ?? '').trim(),
      { reason: 'limit_setting_capped', using: MAX_JSON_BODY_READ_TIMEOUT_MS },
    )
  }
  return capJsonBodyReadTimeoutMs(setting)
}

/**
 * Reads every request limit once, so a setting that is ignored or capped is warned about in the
 * startup logs instead of on the first request that happens to read it (Tier 2 review of #125: a
 * server with two bad settings logged nothing at boot). The production server calls this when it
 * starts listening. Each warning is still written once per setting and value.
 */
export function checkLimitSettingsAtStartup(): void {
  resolveMaxQuestionLength()
  resolveMaxTopDocumentCount()
  resolveMaxCampgroundIdLength()
  resolveMaxJsonBodyBytes()
  resolveJsonBodyReadTimeoutMs()
}

export function capJsonBodyReadTimeoutMs(timeoutMs: number): number {
  return Math.min(timeoutMs, MAX_JSON_BODY_READ_TIMEOUT_MS)
}

/**
 * The limit for one read. A limit handed to the reader is used only when it is a positive finite
 * number; otherwise the setting is. setTimeout treats NaN, 0 and a negative delay as 1 ms, which
 * would give up on any body that does not arrive at once.
 */
export function jsonBodyReadTimeoutMsFor(requested: unknown): number {
  const usable = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
  return capJsonBodyReadTimeoutMs(usable ? requested : resolveJsonBodyReadTimeoutMs())
}

export function looksLikeProbePattern(value: string): boolean {
  const normalized = (value ?? '').trim()
  if (normalized.length === 0) {
    return false
  }

  return PROBE_PATTERNS.some((pattern) => pattern.test(normalized))
}

export function isValidTopDocumentCount(topDocumentCount: unknown): boolean {
  if (topDocumentCount === undefined) {
    return true
  }

  if (typeof topDocumentCount !== 'number' || !Number.isInteger(topDocumentCount)) {
    return false
  }

  return topDocumentCount >= 1 && topDocumentCount <= resolveMaxTopDocumentCount()
}

export interface AskGuardrailInput {
  question: string
  topDocumentCount?: number
  campgroundId?: string
  documentType?: string
}

export function validateAskRequestGuardrails(value: AskGuardrailInput): GuardrailResult {
  if (value.question.length > resolveMaxQuestionLength()) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: QUESTION_TOO_LONG_ERROR },
    }
  }

  if (looksLikeProbePattern(value.question)) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: PROBE_PATTERN_DETECTED_ERROR },
    }
  }

  if (!isValidTopDocumentCount(value.topDocumentCount)) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: TOP_DOCUMENT_COUNT_INVALID_ERROR },
    }
  }

  if (typeof value.campgroundId === 'string') {
    const campgroundGuardrail = validateCampgroundIdGuardrails(value.campgroundId)
    if (!campgroundGuardrail.ok) {
      return campgroundGuardrail
    }
  }

  if (typeof value.documentType === 'string' && looksLikeProbePattern(value.documentType)) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: PROBE_PATTERN_DETECTED_ERROR },
    }
  }

  return { ok: true }
}

export function validateSummaryRequestGuardrails(value: { campgroundId: string }): GuardrailResult {
  return validateCampgroundIdGuardrails(value.campgroundId)
}

export function validateCampgroundIdGuardrails(campgroundId: string): GuardrailResult {
  if (campgroundId.length > resolveMaxCampgroundIdLength()) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: CAMPGROUND_ID_TOO_LONG_ERROR },
    }
  }

  if (looksLikeProbePattern(campgroundId)) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: PROBE_PATTERN_DETECTED_ERROR },
    }
  }

  if (!/^[a-z0-9-]+$/.test(campgroundId)) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: CAMPGROUND_ID_INVALID_ERROR },
    }
  }

  return { ok: true }
}

export class JsonBodyTooLargeError extends Error {
  constructor(message = JSON_BODY_TOO_LARGE_ERROR) {
    super(message)
    this.name = 'JsonBodyTooLargeError'
  }
}

/**
 * Recorded when the client hung up before its body arrived. No answer is sent (nobody is left to
 * read it); 499 is the usual code for "client closed the request", and it keeps these out of the
 * count of server errors.
 */
export const CLIENT_CLOSED_REQUEST_STATUS = 499

export class RequestClosedBeforeBodyError extends Error {
  constructor(message = 'Request closed before the body ended.') {
    super(message)
    this.name = 'RequestClosedBeforeBodyError'
  }
}

const requestStreamErrors = new WeakSet<object>()

/**
 * Marks an error that the request stream itself raised while its body was being read. A request
 * stream errors only when its connection fails: a reset shows up as "aborted", before `close`.
 * The error is passed on unchanged; this only lets a route recognise it later.
 */
export function markRequestStreamError(error: unknown): void {
  if (typeof error === 'object' && error !== null) requestStreamErrors.add(error)
}

/**
 * Yes when the client went away before its body arrived. Decided by where the error came from,
 * never by its code or message: a provider call can fail with the same "ECONNRESET", and that
 * is a real failure.
 */
export function isClientGoneBeforeBody(error: unknown): boolean {
  return (
    error instanceof RequestClosedBeforeBodyError ||
    (typeof error === 'object' && error !== null && requestStreamErrors.has(error))
  )
}

export class JsonBodyReadTimeoutError extends Error {
  constructor(message = JSON_BODY_READ_TIMEOUT_ERROR) {
    super(message)
    this.name = 'JsonBodyReadTimeoutError'
  }
}
