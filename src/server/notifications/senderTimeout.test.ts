/** @jest-environment node */
import { listRecentMessages, sendSms } from './twilioSmsSender.js'
import { sendEmail } from './emailSender.js'
import { sendPushover } from './pushoverSender.js'

/**
 * A provider that accepts the connection and never answers. Like real fetch, it
 * rejects only when the request's AbortSignal fires; with no signal it hangs forever.
 */
function hangingFetch(): typeof fetch {
  return ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal
      signal?.addEventListener('abort', () => reject(signal.reason))
    })) as unknown as typeof fetch
}

const TIMEOUT_MS = 30

describe('notification senders are bounded by a timeout', () => {
  it('sendSms reports a hung Twilio request as a timeout failure', async () => {
    const res = await sendSms('+15551112222', 'hi', {
      fetchImpl: hangingFetch(),
      accountSid: 'AC',
      authToken: 't',
      fromNumber: '+15550000000',
      timeoutMs: TIMEOUT_MS,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(`Twilio request timed out after ${TIMEOUT_MS}ms`)
  }, 2000)

  it('listRecentMessages reports a hung Twilio request as a timeout failure', async () => {
    const res = await listRecentMessages(
      { to: '+15551112222' },
      { fetchImpl: hangingFetch(), accountSid: 'AC', authToken: 't', timeoutMs: TIMEOUT_MS },
    )
    expect(res.ok).toBe(false)
    expect(res.error).toBe(`Twilio request timed out after ${TIMEOUT_MS}ms`)
  }, 2000)

  it('sendEmail reports a hung Resend request as a timeout failure', async () => {
    const res = await sendEmail('me@example.com', 's', 'b', {
      fetchImpl: hangingFetch(),
      apiKey: 're_x',
      timeoutMs: TIMEOUT_MS,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(`Email request timed out after ${TIMEOUT_MS}ms`)
  }, 2000)

  it('sendPushover reports a hung Pushover request as a timeout failure', async () => {
    const res = await sendPushover('m', {}, {
      fetchImpl: hangingFetch(),
      appToken: 'a',
      userKey: 'u',
      timeoutMs: TIMEOUT_MS,
    })
    expect(res.ok).toBe(false)
    expect(res.error).toBe(`Pushover request timed out after ${TIMEOUT_MS}ms`)
  }, 2000)

  it('passes an AbortSignal to fetch even when no timeout is configured (default bound)', async () => {
    const seen: Array<AbortSignal | null | undefined> = []
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      seen.push(init?.signal)
      return { ok: true, status: 201, json: async () => ({ sid: 'SM1', status: 1, id: 'e1' }) }
    }) as unknown as typeof fetch

    await sendSms('+15551112222', 'hi', { fetchImpl, accountSid: 'AC', authToken: 't', fromNumber: '+1555' })
    await listRecentMessages({}, { fetchImpl, accountSid: 'AC', authToken: 't' })
    await sendEmail('me@example.com', 's', 'b', { fetchImpl, apiKey: 're_x' })
    await sendPushover('m', {}, { fetchImpl, appToken: 'a', userKey: 'u' })

    expect(seen).toHaveLength(4)
    for (const signal of seen) expect(signal).toBeInstanceOf(AbortSignal)
  })
})
