/** @jest-environment node */
import net from 'node:net'
import type { AddressInfo } from 'node:net'

import { sendSms } from './twilioSmsSender.js'
import { sendEmail } from './emailSender.js'
import { sendPushover } from './pushoverSender.js'

// The other tests hand the senders an error object built by hand. These use the real fetch
// against a real local socket, so they prove the shape this Node version actually throws.
describe('refused or not, with a real socket', () => {
  /** A fetch that sends the request to a local port instead of the provider. */
  const toPort = (port: number, host = '127.0.0.1') =>
    ((_url: string, init?: RequestInit) => fetch(`http://${host}:${port}/`, init)) as unknown as typeof fetch

  const senders: Array<[string, (fetchImpl: typeof fetch) => Promise<{ ok: boolean; refused?: boolean; error?: string }>]> = [
    ['text', (fetchImpl) => sendSms('+15550001111', 'hi', { fetchImpl, accountSid: 'AC', authToken: 't', fromNumber: '+15559990000' })],
    ['email', (fetchImpl) => sendEmail('camper@example.com', 's', 'hi', { fetchImpl, apiKey: 're_test' })],
    ['push', (fetchImpl) => sendPushover('hi', {}, { fetchImpl, appToken: 'a', userKey: 'u' })],
  ]

  /** A port with nothing listening: listen, note the port, close. */
  async function closedPort(): Promise<number> {
    const server = net.createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as AddressInfo
    await new Promise((resolve) => server.close(resolve))
    return port
  }

  /** A server that reads the whole request, then does `after` to the connection. */
  async function serverThat(after: (socket: net.Socket) => void): Promise<{ port: number; received: () => number; stop: () => Promise<void> }> {
    let received = 0
    const server = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.once('data', () => {
        received += 1
        after(socket)
      })
    })
    server.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    return {
      port: (server.address() as AddressInfo).port,
      received: () => received,
      stop: () => new Promise((resolve) => server.close(() => resolve())),
    }
  }

  describe.each(senders)('%s', (_name, send) => {
    it('nothing listening: refused, the request never left', async () => {
      const r = await send(toPort(await closedPort()))
      expect(r).toMatchObject({ ok: false, refused: true })
    })

    it('nothing listening on a name with two addresses: refused', async () => {
      // "localhost" resolves to IPv4 and IPv6, so fetch reports the two failures together.
      const r = await send(toPort(await closedPort(), 'localhost'))
      expect(r).toMatchObject({ ok: false, refused: true })
    })

    it('the connection is reset after the request arrived: not refused', async () => {
      const server = await serverThat((socket) => socket.resetAndDestroy())
      try {
        const r = await send(toPort(server.port))
        expect(r.ok).toBe(false)
        expect(r.refused).toBeFalsy()
        expect(server.received()).toBe(1)
      } finally {
        await server.stop()
      }
    })

    it('the connection is closed with no answer after the request arrived: not refused', async () => {
      const server = await serverThat((socket) => socket.end())
      try {
        const r = await send(toPort(server.port))
        expect(r.ok).toBe(false)
        expect(r.refused).toBeFalsy()
        expect(server.received()).toBe(1)
      } finally {
        await server.stop()
      }
    })

    it('the provider answers 503: refused; 504: not', async () => {
      let status = 503
      const server = await serverThat((socket) => socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`))
      try {
        expect(await send(toPort(server.port))).toMatchObject({ ok: false, refused: true })
        status = 504
        const r = await send(toPort(server.port))
        expect(r.ok).toBe(false)
        expect(r.refused).toBeFalsy()
      } finally {
        await server.stop()
      }
    })
  })
})
