/**
 * Bound on every notification provider request (Twilio, Resend, Pushover). Without it, one
 * provider that accepts the connection and never answers hangs the send, and with it the whole
 * watcher tick: the scheduler skips ticks while one is running, so alerts stop for every watch.
 */
export const DEFAULT_NOTIFY_TIMEOUT_MS = 10_000

/**
 * Signal for one provider request. It bounds the request; a body read that times out after a 2xx
 * is swallowed by each sender's `res.json().catch(...)`. The SMS and email senders then return ok
 * (the provider accepted the send). Pushover needs `status: 1` from the body, so it returns a
 * failure there, one that is NOT marked `refused`: the push may have been delivered.
 */
export function notifySignal(timeoutMs: number | undefined): AbortSignal {
  return AbortSignal.timeout(timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS)
}

/**
 * Error text for a failed provider request. A timeout is named as one (with its bound), never
 * passed through as DOMException text, so it reads as a failure in logs and results.
 */
export function notifyErrorMessage(err: unknown, provider: string, timeoutMs: number | undefined): string {
  const name = (err as { name?: unknown } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `${provider} request timed out after ${timeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS}ms`
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * Socket errors that mean no connection was made, so the provider never saw the request: nothing
 * listening, the name did not resolve, no route to the address, or the connection attempt itself
 * timed out.
 *
 * Measured 2026-12-11 with a real fetch (Node 26): the connection-attempt timeout
 * (UND_ERR_CONNECT_TIMEOUT) arrives after about 10.3 s. The default bound on a send is 10 s
 * (DEFAULT_NOTIFY_TIMEOUT_MS), so for an address that swallows packets the bound fires first and
 * the send ends as a timeout, which is NOT a refusal. That entry only matters when a caller sets
 * a longer bound.
 */
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * True when a thrown request error means the request never reached the provider: one of the
 * NEVER_CONNECTED codes, on the error or on its cause (fetch throws TypeError('fetch failed') with
 * the socket error as the cause; for a name with several addresses the cause is an AggregateError
 * that carries the same code). Anything else, a timeout or a connection that dropped part-way,
 * may have happened AFTER the provider accepted the message.
 */
export function requestNeverLeft(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code
  const cause = (err as { cause?: unknown } | null)?.cause
  return [code(err), code(cause)].some((c) => typeof c === 'string' && NEVER_CONNECTED.has(c))
}

/** Gateway errors: a proxy in front of the provider gave up, often after the provider took the message. */
const GATEWAY_ERRORS = new Set([502, 504])

/**
 * On a failed send: true when the provider certainly did not accept the message, because it
 * answered with an error status. Only such a send is safe to repeat. A gateway error (502, 504)
 * is not certain: the message may have been accepted behind the proxy.
 *
 * 503 stays a refusal on purpose. It is what a provider answers when it is down or shedding load,
 * the case a retry exists for. A proxy can also answer 503 after its upstream accepted a request;
 * that risk is accepted (an alert may then be sent up to 3 times).
 */
export function refusedByStatus(status: number): boolean {
  return status >= 400 && !GATEWAY_ERRORS.has(status)
}

/** Client-error statuses that describe a passing condition, not a wrong request. */
const PASSING_CLIENT_ERRORS = new Set([408, 425, 429])

/**
 * For a send the provider REFUSED: could sending the same request again get a different answer?
 * Yes when no request was made (no status), when the provider failed (5xx), or when it asked the
 * caller to wait (408, 425, 429). No for any other 4xx: the request itself is wrong (a number
 * that is not a phone number, a key that is not valid), so each retry is a wasted provider call.
 */
export function worthRetryingStatus(status: number | undefined): boolean {
  if (status === undefined) return true
  return status >= 500 || PASSING_CLIENT_ERRORS.has(status)
}
