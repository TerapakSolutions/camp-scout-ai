/**
 * Email alerts via Resend's REST API (raw fetch — lean deps). No A2P/carrier
 * registration nightmare like SMS: email just works. Needs RESEND_API_KEY;
 * EMAIL_FROM defaults to Resend's onboarding sender, which can deliver to your
 * own account email with no domain setup (fine for personal use). Degrades
 * gracefully: no key -> inert.
 */
import { notifyErrorMessage, notifySignal, refusedByStatus, requestNeverLeft } from './sendTimeout.js'

export interface SendEmailDeps {
  fetchImpl?: typeof fetch
  apiKey?: string
  from?: string
  /** Bound on the provider request, ms (default DEFAULT_NOTIFY_TIMEOUT_MS). */
  timeoutMs?: number
}

export interface SendEmailResult {
  ok: boolean
  /** Resend's short name for the error (for example `validation_error`), when it gave one. */
  errorName?: string
  id?: string
  status?: number
  error?: string
  /**
   * On a failure: true when the provider certainly did not accept the message (it answered with
   * an error status, or the request never left). Absent means it MAY have been delivered.
   */
  refused?: boolean
}

const DEFAULT_FROM = 'Camp Scout AI <onboarding@resend.dev>'

export function emailConfigured(deps: SendEmailDeps = {}): boolean {
  return Boolean(deps.apiKey ?? process.env.RESEND_API_KEY)
}

export async function sendEmail(
  to: string,
  subject: string,
  text: string,
  deps: SendEmailDeps = {},
): Promise<SendEmailResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const apiKey = deps.apiKey ?? process.env.RESEND_API_KEY
  const from = deps.from ?? process.env.EMAIL_FROM ?? DEFAULT_FROM

  if (!apiKey) return { ok: false, refused: true, error: 'Email not configured (missing RESEND_API_KEY)' }
  if (!to) return { ok: false, refused: true, error: 'missing recipient email' }

  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ from, to, subject, text }),
      signal: notifySignal(deps.timeoutMs),
    })
    const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        refused: refusedByStatus(res.status),
        error: data.message || `HTTP ${res.status}`,
        errorName: typeof data.name === 'string' ? data.name : undefined,
      }
    }
    return { ok: true, status: res.status, id: data.id }
  } catch (err) {
    return { ok: false, refused: requestNeverLeft(err), error: notifyErrorMessage(err, 'Email', deps.timeoutMs) }
  }
}
