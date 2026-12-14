/** @jest-environment node */
import { EventEmitter } from 'events'

import { readJsonRequestBody } from './jsonBody.js'
import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  API_MAX_CAMPGROUND_ID_LENGTH_ENV,
  API_MAX_JSON_BODY_BYTES_ENV,
  API_MAX_QUESTION_LENGTH_ENV,
  API_MAX_TOP_DOCUMENT_COUNT_ENV,
  DEFAULT_JSON_BODY_READ_TIMEOUT_MS,
  DEFAULT_MAX_CAMPGROUND_ID_LENGTH,
  DEFAULT_MAX_JSON_BODY_BYTES,
  DEFAULT_MAX_QUESTION_LENGTH,
  DEFAULT_MAX_TOP_DOCUMENT_COUNT,
  JsonBodyReadTimeoutError,
  resolveJsonBodyReadTimeoutMs,
  resolveMaxCampgroundIdLength,
  resolveMaxJsonBodyBytes,
  resolveMaxQuestionLength,
  resolveMaxTopDocumentCount,
} from './requestGuardrails.js'

// These settings were read with parseInt, which stops at the first character that is not a digit
// and keeps what came before. "1e9" became 1: a body-read limit of 1 ms, or a body size limit of
// 1 byte, either of which refuses every request. A value that is not a whole number written in
// digits is a mistake, and a mistake falls back to the default.
describe('request limit settings', () => {
  const settings = [
    ['the body read limit', API_JSON_BODY_READ_TIMEOUT_MS_ENV, resolveJsonBodyReadTimeoutMs, DEFAULT_JSON_BODY_READ_TIMEOUT_MS],
    ['the body size limit', API_MAX_JSON_BODY_BYTES_ENV, resolveMaxJsonBodyBytes, DEFAULT_MAX_JSON_BODY_BYTES],
    ['the question length limit', API_MAX_QUESTION_LENGTH_ENV, resolveMaxQuestionLength, DEFAULT_MAX_QUESTION_LENGTH],
    ['the document count limit', API_MAX_TOP_DOCUMENT_COUNT_ENV, resolveMaxTopDocumentCount, DEFAULT_MAX_TOP_DOCUMENT_COUNT],
    ['the campground id length limit', API_MAX_CAMPGROUND_ID_LENGTH_ENV, resolveMaxCampgroundIdLength, DEFAULT_MAX_CAMPGROUND_ID_LENGTH],
  ]
  const names = settings.map(([, envName]) => envName)
  const before = {}

  beforeEach(() => {
    for (const name of names) {
      before[name] = process.env[name]
      delete process.env[name]
    }
  })

  afterEach(() => {
    jest.useRealTimers()
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
  })

  describe.each(settings)('%s', (_label, envName, resolve, defaultValue) => {
    it.each([
      ['1e9'],
      ['2e3'],
      ['10s'],
      ['30000ms'],
      ['10.5'],
      ['5 000'],
      ['16_384'],
      ['1,000'],
      ['0x10'],
      ['+5'],
      ['-5'],
      ['0'],
      ['000'],
      [''],
      ['   '],
      ['abc'],
      ['Infinity'],
      ['NaN'],
      ['99999999999999999999'],
    ])('falls back to the default for %j', (value) => {
      process.env[envName] = value

      expect(resolve()).toBe(defaultValue)
    })

    it.each([
      ['7', 7],
      ['42', 42],
      [' 42 ', 42],
      ['042', 42],
      ['42\n', 42],
    ])('reads %j as %i', (value, expected) => {
      process.env[envName] = value

      expect(resolve()).toBe(expected)
    })

    it('uses the default when it is not set', () => {
      expect(resolve()).toBe(defaultValue)
    })
  })

  // What "1e9" used to do to a real read: give up after 1 ms.
  it('does not give up on a body after 1 ms when the read limit is set to "1e9"', async () => {
    jest.useFakeTimers()
    process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '1e9'
    const req = new EventEmitter()
    req.destroy = jest.fn()
    let outcome = 'waiting'
    readJsonRequestBody(req).then(
      () => {
        outcome = 'read'
      },
      (error) => {
        outcome = error
      },
    )

    await jest.advanceTimersByTimeAsync(DEFAULT_JSON_BODY_READ_TIMEOUT_MS - 1)
    expect(outcome).toBe('waiting')

    await jest.advanceTimersByTimeAsync(1)
    expect(outcome).toBeInstanceOf(JsonBodyReadTimeoutError)
  })

  // setTimeout treats NaN, 0 and a negative delay as 1 ms.
  it.each([[Number.NaN], [0], [-1], [Number.NEGATIVE_INFINITY], [Number.POSITIVE_INFINITY], ['5000'], [null]])(
    'uses the setting, not 1 ms, when the reader is handed the limit %p',
    async (timeoutMs) => {
      jest.useFakeTimers()
      const req = new EventEmitter()
      req.destroy = jest.fn()
      let outcome = 'waiting'
      readJsonRequestBody(req, { timeoutMs }).then(
        () => {
          outcome = 'read'
        },
        (error) => {
          outcome = error
        },
      )

      await jest.advanceTimersByTimeAsync(DEFAULT_JSON_BODY_READ_TIMEOUT_MS - 1)
      expect(outcome).toBe('waiting')

      await jest.advanceTimersByTimeAsync(1)
      expect(outcome).toBeInstanceOf(JsonBodyReadTimeoutError)
    },
  )

  it('still honors a small whole-number limit handed to the reader', async () => {
    jest.useFakeTimers()
    const req = new EventEmitter()
    req.destroy = jest.fn()
    let outcome = 'waiting'
    readJsonRequestBody(req, { timeoutMs: 50 }).catch((error) => {
      outcome = error
    })

    await jest.advanceTimersByTimeAsync(49)
    expect(outcome).toBe('waiting')
    await jest.advanceTimersByTimeAsync(1)
    expect(outcome).toBeInstanceOf(JsonBodyReadTimeoutError)
  })
})
