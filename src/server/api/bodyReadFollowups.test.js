/** @jest-environment node */
import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readJsonRequestBody } from './askRoute.js'
import { handleWatchRoutes } from './watchRoute.js'
import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  DEFAULT_JSON_BODY_READ_TIMEOUT_MS,
  JsonBodyReadTimeoutError,
  MAX_JSON_BODY_READ_TIMEOUT_MS,
  resolveJsonBodyReadTimeoutMs,
} from './requestGuardrails.js'
import { getDb, __resetDbForTests } from '../db/index.js'
import { users } from '../db/schema.js'
import { signSession } from '../auth/jwt.js'
import { SESSION_COOKIE } from '../auth/cookies.js'

describe('body read limit: follow-ups', () => {
  // setTimeout treats a delay above 2^31-1 ms as 1 ms. A very large setting would turn the limit
  // into "refuse any body that does not arrive in one piece".
  describe('a very large setting', () => {
    let before
    beforeEach(() => {
      before = process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
    })
    afterEach(() => {
      jest.useRealTimers()
      if (before === undefined) delete process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
      else process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = before
    })

    it('is capped at five minutes', () => {
      expect(MAX_JSON_BODY_READ_TIMEOUT_MS).toBe(300_000)

      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '3000000000'
      expect(resolveJsonBodyReadTimeoutMs()).toBe(300_000)
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '300001'
      expect(resolveJsonBodyReadTimeoutMs()).toBe(300_000)
    })

    it('leaves a setting at or under the cap alone', () => {
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '300000'
      expect(resolveJsonBodyReadTimeoutMs()).toBe(300_000)
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '2500'
      expect(resolveJsonBodyReadTimeoutMs()).toBe(2_500)
      delete process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV]
      expect(resolveJsonBodyReadTimeoutMs()).toBe(DEFAULT_JSON_BODY_READ_TIMEOUT_MS)
    })

    it('does not give up after 1 ms when the reader is handed a huge limit', async () => {
      jest.useFakeTimers()
      const req = new EventEmitter()
      req.destroy = jest.fn()
      let outcome = 'waiting'
      readJsonRequestBody(req, { timeoutMs: 3_000_000_000 }).then(
        () => {
          outcome = 'read'
        },
        (error) => {
          outcome = error
        },
      )

      jest.advanceTimersByTime(299_999)
      await Promise.resolve()
      expect(outcome).toBe('waiting')

      jest.advanceTimersByTime(1)
      await Promise.resolve()
      await Promise.resolve()
      expect(outcome).toBeInstanceOf(JsonBodyReadTimeoutError)
    })
  })

  describe('a body over the size limit', () => {
    const oversized = (options) => {
      const req = new EventEmitter()
      req.destroy = jest.fn()
      const result = readJsonRequestBody(req, { maxBytes: 4, timeoutMs: 1_000, ...options }).catch((error) => error)
      req.emit('data', Buffer.from('12345'))
      return { req, result }
    }

    it('drops the connection by default, as before', async () => {
      const { req, result } = oversized({})

      expect((await result).name).toBe('JsonBodyTooLargeError')
      expect(req.destroy).toHaveBeenCalledTimes(1)
    })

    it('leaves the connection to a caller that answers 413 itself', async () => {
      const { req, result } = oversized({ destroyWhenTooLarge: false })

      expect((await result).name).toBe('JsonBodyTooLargeError')
      expect(req.destroy).not.toHaveBeenCalled()
    })
  })

  // The watch routes read bodies with their own code, which had no time limit of its own.
  describe('the watch routes', () => {
    const SECRET = 'test-secret-at-least-16-chars-long'
    const USER = randomUUID()
    const NAMES = ['DATABASE_PATH', 'SESSION_SECRET', API_JSON_BODY_READ_TIMEOUT_MS_ENV]
    const prev = {}
    let dir
    let server
    let cookie

    beforeEach(async () => {
      for (const name of NAMES) prev[name] = process.env[name]
      dir = mkdtempSync(join(tmpdir(), 'campscout-watchbody-'))
      process.env.DATABASE_PATH = join(dir, 'w.sqlite')
      process.env.SESSION_SECRET = SECRET
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '150'
      __resetDbForTests(null)
      getDb()
        .insert(users)
        .values([{ id: USER, email: 'camper@example.test', googleSub: `sub-${USER}`, name: 'Camper' }])
        .run()
      cookie = `${SESSION_COOKIE}=${signSession({ uid: USER, email: 'camper@example.test' })}`
      server = createServer((req, res) => {
        handleWatchRoutes(req, res).then((handled) => {
          if (!handled) res.end('not handled')
        })
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    })

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve))
      __resetDbForTests(null)
      for (const name of NAMES) {
        if (prev[name] === undefined) delete process.env[name]
        else process.env[name] = prev[name]
      }
      rmSync(dir, { recursive: true, force: true })
    })

    const exchange = (bytes) =>
      new Promise((resolve, reject) => {
        let received = ''
        const started = Date.now()
        const socket = connect(server.address().port, '127.0.0.1', () => socket.write(bytes))
        socket.on('data', (chunk) => {
          received += chunk.toString('utf8')
        })
        socket.on('close', () => resolve({ text: received, ms: Date.now() - started }))
        socket.on('error', reject)
      })
    const head = (method, path, length) =>
      `${method} ${path} HTTP/1.1\r\n` +
      'Host: localhost\r\n' +
      `Cookie: ${cookie}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${length}\r\n`

    it.each([
      ['POST', '/api/watches'],
      ['PUT', '/api/settings/contact'],
    ])('answers 408 and closes the connection when a %s %s body stops arriving', async (method, path) => {
      const { text, ms } = await exchange(`${head(method, path, 200)}\r\n{"platform":"rec`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 408 Request Timeout')
      expect(text.toLowerCase()).toContain('connection: close')
      expect(ms).toBeGreaterThanOrEqual(140)
      expect(ms).toBeLessThan(3_000)
    })

    it('still reads a complete body', async () => {
      const body = JSON.stringify({ nope: true })

      const { text } = await exchange(
        `${head('POST', '/api/watches', Buffer.byteLength(body))}Connection: close\r\n\r\n${body}`,
      )

      // The body was read and judged: a 400 about its content, not a 408 or a 500.
      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
    })

    it('still answers 400 for a body that is not JSON', async () => {
      const { text } = await exchange(`${head('POST', '/api/watches', 5)}Connection: close\r\n\r\n{nope`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
      expect(text).toContain('Invalid JSON body.')
    })

    it('still answers 400 for a body of null', async () => {
      const { text } = await exchange(`${head('POST', '/api/watches', 4)}Connection: close\r\n\r\nnull`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
      expect(text).toContain('Invalid JSON body.')
    })

    it('still treats no body as an empty object, judged on its content', async () => {
      const { text } = await exchange(`${head('POST', '/api/watches', 0)}Connection: close\r\n\r\n`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
      expect(text).not.toContain('Invalid JSON body.')
    })

    // Before, this was a 500 ("Watch route error").
    it('answers 413 and closes the connection for a body over the size limit', async () => {
      const big = JSON.stringify({ pad: 'x'.repeat(120_000) })

      const { text } = await exchange(
        `${head('POST', '/api/watches', Buffer.byteLength(big))}\r\n${big}`,
      )

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 413 Payload Too Large')
      expect(text.toLowerCase()).toContain('connection: close')
    })

    it('still answers 400 for a body that is JSON but not an object', async () => {
      const { text } = await exchange(`${head('POST', '/api/watches', 5)}Connection: close\r\n\r\n[1,2]`)

      expect(text.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
      expect(text).toContain('Invalid JSON body.')
    })
  })
})
