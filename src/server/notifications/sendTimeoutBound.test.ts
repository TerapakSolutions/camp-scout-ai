/** @jest-environment node */
import { createServer, type Server } from 'node:net'
import type { AddressInfo } from 'node:net'

import { CONNECT_GIVE_UP_MS, DEFAULT_NOTIFY_TIMEOUT_MS, requestNeverLeft } from './sendTimeout.js'
import { sendSms } from './twilioSmsSender.js'

// A provider address that swallows packets never connects. Node gives up connecting after about
// 10.5 s and says so (UND_ERR_CONNECT_TIMEOUT): the request never left, so the alert is safe to
// retry. If our own bound fires first, the send ends as a plain timeout, which "may have been
// delivered", is not retried, and the alert is lost. So our bound must be the longer of the two.
//
// Measured 2026-12-12 with a real fetch to 10.255.255.1, on Node 20.20.2 and Node 26.13.1:
//   bound 10 000 ms -> TimeoutError at 10 003 ms
//   bound 12 000 ms -> UND_ERR_CONNECT_TIMEOUT at about 10 530 ms
describe('the bound on a send, and a provider that swallows packets', () => {
  it('is long enough for Node to give up connecting first', () => {
    expect(CONNECT_GIVE_UP_MS).toBe(10_600)
    expect(DEFAULT_NOTIFY_TIMEOUT_MS).toBeGreaterThanOrEqual(CONNECT_GIVE_UP_MS + 1_000)
  })

  it('is not so long that one stalled provider holds a tick for long', () => {
    expect(DEFAULT_NOTIFY_TIMEOUT_MS).toBeLessThanOrEqual(15_000)
  })

  it('names its bound in the error when a provider accepts the connection and never answers', async () => {
    // A real socket that accepts and stays silent: the bound, not the connection, ends the send.
    const sockets = new Set<import('node:net').Socket>()
    const server: Server = createServer((s) => {
      sockets.add(s)
      s.on('error', () => {})
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    const realFetch = globalThis.fetch
    try {
      const result = await sendSms('+15551112222', 'hello', {
        fetchImpl: ((_url: string, init: RequestInit) => realFetch(`http://127.0.0.1:${port}/`, init)) as unknown as typeof fetch,
        accountSid: 'ACtest',
        authToken: 'tok',
        fromNumber: '+15559990000',
        timeoutMs: 300,
      })
      expect(result).toMatchObject({ ok: false, error: 'Twilio request timed out after 300ms' })
      expect(result.refused).toBeFalsy()
    } finally {
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(r))
    }
  })

  it('treats the give-up-connecting error as a request that never left', () => {
    const err = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
    expect(requestNeverLeft(err)).toBe(true)
  })
})
