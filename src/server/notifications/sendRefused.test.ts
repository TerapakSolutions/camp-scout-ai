/** @jest-environment node */
import { sendSms } from './twilioSmsSender.js'
import { sendEmail } from './emailSender.js'
import { sendPushover } from './pushoverSender.js'
import { requestNeverLeft } from './sendTimeout.js'

// A failed send is only safe to repeat when the provider certainly did not accept it. Each sender
// says so with `refused`. Anything it cannot be sure of is left unmarked.
describe('which failed sends a provider certainly refused', () => {
  const answering = (status: number, body: unknown) =>
    (async () => ({ ok: status < 400, status, json: async () => body })) as unknown as typeof fetch
  const throwing = (err: unknown) =>
    (async () => {
      throw err
    }) as unknown as typeof fetch
  // What Node's fetch throws for socket errors: TypeError('fetch failed') with the cause attached.
  const socketError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } })
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  const stalledBody = (async () => ({
    ok: true,
    status: 200,
    json: async () => Promise.reject(new Error('aborted')),
  })) as unknown as typeof fetch

  const senders: Array<[string, (fetchImpl: typeof fetch) => Promise<{ ok: boolean; refused?: boolean }>]> = [
    ['text', (fetchImpl) => sendSms('+15550001111', 'hi', { fetchImpl, accountSid: 'AC', authToken: 't', fromNumber: '+15559990000' })],
    ['email', (fetchImpl) => sendEmail('camper@example.com', 's', 'hi', { fetchImpl, apiKey: 're_test' })],
    ['push', (fetchImpl) => sendPushover('hi', {}, { fetchImpl, appToken: 'a', userKey: 'u' })],
  ]

  describe.each(senders)('%s', (_name, send) => {
    it.each([400, 401, 429, 500, 503])('an HTTP %i answer is a refusal', async (status) => {
      const r = await send(answering(status, { message: 'no', errors: ['no'] }))
      expect(r).toMatchObject({ ok: false, refused: true })
    })

    it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])('%s is a refusal: the request never left', async (code) => {
      expect(await send(throwing(socketError(code)))).toMatchObject({ ok: false, refused: true })
    })

    it.each(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])('%s is not: the request may have arrived', async (code) => {
      const r = await send(throwing(socketError(code)))
      expect(r.ok).toBe(false)
      expect(r.refused).toBeFalsy()
    })

    it('a timeout is not', async () => {
      const r = await send(throwing(timeout))
      expect(r.ok).toBe(false)
      expect(r.refused).toBeFalsy()
    })

    it('an unexplained error is not', async () => {
      const r = await send(throwing(new TypeError('fetch failed')))
      expect(r.ok).toBe(false)
      expect(r.refused).toBeFalsy()
    })
  })

  it('a push that was answered 200 with no readable reply is not a refusal', async () => {
    const r = await sendPushover('hi', {}, { fetchImpl: stalledBody, appToken: 'a', userKey: 'u' })
    expect(r.ok).toBe(false)
    expect(r.refused).toBeFalsy()
  })

  it('a send with nothing set up is a refusal: no request is made', async () => {
    const never = throwing(new Error('must not be called'))
    expect(await sendSms('', 'hi', { fetchImpl: never, accountSid: 'AC', authToken: 't', fromNumber: '+1555' })).toMatchObject({ ok: false, refused: true })
    expect(await sendEmail('', 's', 'hi', { fetchImpl: never, apiKey: 're_test' })).toMatchObject({ ok: false, refused: true })
    expect(await sendPushover('', {}, { fetchImpl: never, appToken: 'a', userKey: 'u' })).toMatchObject({ ok: false, refused: true })
  })

  it('reads the socket error from the error or from its cause', () => {
    expect(requestNeverLeft(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(true)
    expect(requestNeverLeft(socketError('ECONNREFUSED'))).toBe(true)
    expect(requestNeverLeft(null)).toBe(false)
    expect(requestNeverLeft('ECONNREFUSED')).toBe(false)
  })
})
