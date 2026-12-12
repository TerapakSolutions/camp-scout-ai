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
 * True when a thrown request error means the request never reached the provider (nothing
 * listening, or the name did not resolve). Anything else, a timeout or a connection that dropped
 * part-way, may have happened AFTER the provider accepted the message.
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
 */
export function refusedByStatus(status: number): boolean {
  return status >= 400 && !GATEWAY_ERRORS.has(status)
}
