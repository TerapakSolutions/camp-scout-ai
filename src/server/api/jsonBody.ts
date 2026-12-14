/**
 * The one JSON body reader for the API routes. It lives in its own file so a route can use it
 * without importing another route.
 */

import type { IncomingMessage } from 'node:http'

import {
  JsonBodyReadTimeoutError,
  JsonBodyTooLargeError,
  RequestClosedBeforeBodyError,
  markRequestStreamError,
  capJsonBodyReadTimeoutMs,
  resolveJsonBodyReadTimeoutMs,
  resolveMaxJsonBodyBytes,
} from './requestGuardrails.js'

/**
 * Reads and parses a JSON request body.
 *
 * The whole body must arrive within `timeoutMs` (counted from the call, not from the last piece),
 * so a client cannot keep a request open by sending slowly. A paid AI request holds room in the
 * budget while its body is read, which is why this is bounded.
 */
export function readJsonRequestBody(
  req: IncomingMessage,
  options: { maxBytes?: number, timeoutMs?: number, whenEmpty?: unknown, destroyWhenTooLarge?: boolean } = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? resolveMaxJsonBodyBytes()
  const timeoutMs = capJsonBodyReadTimeoutMs(options.timeoutMs ?? resolveJsonBodyReadTimeoutMs())

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const timer = setTimeout(() => {
      finish(() => reject(new JsonBodyReadTimeoutError()))
    }, timeoutMs)

    /** Settle once, and never leave the timer running. */
    function finish(settle: () => void): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle()
    }

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      totalBytes += buffer.length

      if (totalBytes > maxBytes) {
        finish(() => reject(new JsonBodyTooLargeError()))
        // Destroying drops the connection before any answer can be written. A caller that wants to
        // answer 413 turns this off and closes the connection itself.
        if (options.destroyWhenTooLarge !== false) req.destroy()
        return
      }

      chunks.push(buffer)
    })

    req.on('end', () => {
      finish(() => {
        const rawBody = Buffer.concat(chunks).toString('utf8').trim()

        if (rawBody.length === 0) {
          // `null` unless the caller asks for its own marker, to tell "no body" from a body of `null`.
          resolve('whenEmpty' in options ? options.whenEmpty : null)
          return
        }

        try {
          resolve(JSON.parse(rawBody))
        } catch (error) {
          reject(error)
        }
      })
    })

    req.on('error', (error) =>
      finish(() => {
        markRequestStreamError(error)
        reject(error)
      }),
    )
    // The client went away before the body ended. Without this the read waits for the time limit.
    req.on('close', () => finish(() => reject(new RequestClosedBeforeBodyError())))
  })
}
