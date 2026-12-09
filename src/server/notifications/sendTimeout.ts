/**
 * Bound on every notification provider request (Twilio, Resend, Pushover). Without it, one
 * provider that accepts the connection and never answers hangs the send, and with it the whole
 * watcher tick: the scheduler skips ticks while one is running, so alerts stop for every watch.
 */
export const DEFAULT_NOTIFY_TIMEOUT_MS = 10_000

/**
 * Signal for one provider request. It bounds the request; a body read that times out after a 2xx
 * is swallowed by each sender's `res.json().catch(...)` and still returns ok (the provider accepted
 * the send), so don't count on it to fail a slow body.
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
