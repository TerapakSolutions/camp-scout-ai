/** @jest-environment node */
import { EventEmitter } from 'events'

import { readJsonRequestBody } from './jsonBody.js'
import { API_MAX_JSON_BODY_BYTES_ENV, jsonBodyMaxBytesFor } from './requestGuardrails.js'

/**
 * A size limit handed to the body reader must never turn the size check off.
 *
 * The check is `totalBytes > maxBytes`. With NaN that comparison is always false, so on main a NaN
 * limit read a body of any size. A limit that is not a positive finite number now falls back to the
 * setting, the same way the time limit does.
 */
describe('the body size limit handed to the reader', () => {
  const SETTING = 8
  let before
  beforeEach(() => {
    before = process.env[API_MAX_JSON_BODY_BYTES_ENV]
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = String(SETTING)
  })
  afterEach(() => {
    if (before === undefined) delete process.env[API_MAX_JSON_BODY_BYTES_ENV]
    else process.env[API_MAX_JSON_BODY_BYTES_ENV] = before
  })

  /** Sends `body` in one piece and resolves with the parsed value or the error. */
  const read = (body, options) => {
    const req = new EventEmitter()
    req.destroy = jest.fn()
    const result = readJsonRequestBody(req, { timeoutMs: 1_000, ...options }).catch((error) => error)
    req.emit('data', Buffer.from(body))
    req.emit('end')
    return result
  }

  // 20 bytes: over the setting of 8.
  const BIG = '{"q":"0123456789ab"}'

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['-1', -1],
    ['a numeric string', '100000'],
    ['null', null],
    ['an object', {}],
  ])('a limit of %s falls back to the setting, so an oversized body is refused', async (_label, maxBytes) => {
    const outcome = await read(BIG, { maxBytes })

    expect(outcome).toBeInstanceOf(Error)
    expect(outcome.name).toBe('JsonBodyTooLargeError')
  })

  it('no limit uses the setting, as before', async () => {
    expect((await read(BIG, {})).name).toBe('JsonBodyTooLargeError')
    expect(await read('{"q":1}', {})).toEqual({ q: 1 })
  })

  it('a usable limit still wins over the setting, in both directions', async () => {
    // Larger than the setting: the 20-byte body is read.
    expect(await read(BIG, { maxBytes: 100 })).toEqual({ q: '0123456789ab' })
    // Smaller than the setting: a 7-byte body is refused.
    expect((await read('{"q":1}', { maxBytes: 4 })).name).toBe('JsonBodyTooLargeError')
  })

  it('a body exactly at a usable limit is read', async () => {
    expect(await read('{"q":1}', { maxBytes: 7 })).toEqual({ q: 1 })
    expect((await read('{"q":1}', { maxBytes: 6 })).name).toBe('JsonBodyTooLargeError')
  })

  describe('jsonBodyMaxBytesFor', () => {
    it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -5, '12', undefined, null])('%p gives the setting', (value) => {
      expect(jsonBodyMaxBytesFor(value)).toBe(SETTING)
    })

    it.each([1, 7, 100_000])('%p is used as it is', (value) => {
      expect(jsonBodyMaxBytesFor(value)).toBe(value)
    })
  })
})
