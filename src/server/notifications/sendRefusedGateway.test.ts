/** @jest-environment node */
import { sendSms } from './twilioSmsSender.js'
import { sendEmail } from './emailSender.js'
import { sendPushover } from './pushoverSender.js'
import { refusedByStatus, requestNeverLeft } from './sendTimeout.js'

// More cases of "did the provider certainly not accept this send?". A gateway error (502, 504)
// comes from a proxy in front of the provider, often after the provider took the message, so it
// is not a certain refusal. An address that cannot be reached at all is one.
describe('gateway errors and unreachable addresses', () => {
  const answering = (status: number) =>
    (async () => ({ ok: false, status, json: async () => ({}) })) as unknown as typeof fetch
  const throwing = (code: string) =>
    (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code } })
    }) as unknown as typeof fetch

  const senders: Array<[string, (fetchImpl: typeof fetch) => Promise<{ ok: boolean; refused?: boolean }>]> = [
    ['text', (fetchImpl) => sendSms('+15550001111', 'hi', { fetchImpl, accountSid: 'AC', authToken: 't', fromNumber: '+15559990000' })],
    ['email', (fetchImpl) => sendEmail('camper@example.com', 's', 'hi', { fetchImpl, apiKey: 're_test' })],
    ['push', (fetchImpl) => sendPushover('hi', {}, { fetchImpl, appToken: 'a', userKey: 'u' })],
  ]

  describe.each(senders)('%s', (_name, send) => {
    it.each([502, 504])('an HTTP %i answer is not a certain refusal', async (status) => {
      const r = await send(answering(status))
      expect(r.ok).toBe(false)
      expect(r.refused).toBeFalsy()
    })

    it.each([500, 503])('an HTTP %i answer still is', async (status) => {
      expect(await send(answering(status))).toMatchObject({ ok: false, refused: true })
    })

    it.each(['ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])(
      '%s is a refusal: no connection was made',
      async (code) => {
        expect(await send(throwing(code))).toMatchObject({ ok: false, refused: true })
      },
    )
  })

  it('reads the status rule directly', () => {
    expect([399, 400, 404, 429, 500, 501, 502, 503, 504, 505].map(refusedByStatus)).toEqual([
      false, true, true, true, true, true, false, true, false, true,
    ])
    expect(requestNeverLeft({ cause: { code: 'ECONNRESET' } })).toBe(false)
  })
})
