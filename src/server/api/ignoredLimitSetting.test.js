/** @jest-environment node */
import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  API_MAX_JSON_BODY_BYTES_ENV,
  API_MAX_QUESTION_LENGTH_ENV,
  DEFAULT_JSON_BODY_READ_TIMEOUT_MS,
  DEFAULT_MAX_JSON_BODY_BYTES,
  DEFAULT_MAX_QUESTION_LENGTH,
  __resetIgnoredSettingWarningsForTests,
  resolveJsonBodyReadTimeoutMs,
  resolveMaxJsonBodyBytes,
  resolveMaxQuestionLength,
} from './requestGuardrails.js'

/**
 * A limit setting that is set but cannot be read gives the default (#121). Until now that was silent:
 * `API_MAX_JSON_BODY_BYTES=1024b` quietly became 16 384, a LARGER limit than intended, with nothing in
 * the logs. It now logs one warning naming the setting, the value and the default in use.
 *
 * The readers run on every request, so the warning is written once per setting and value, not per call.
 */
describe('a limit setting that is set but ignored', () => {
  const NAMES = [API_MAX_JSON_BODY_BYTES_ENV, API_JSON_BODY_READ_TIMEOUT_MS_ENV, API_MAX_QUESTION_LENGTH_ENV]
  let saved
  let stderr

  beforeEach(() => {
    saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]))
    for (const name of NAMES) delete process.env[name]
    __resetIgnoredSettingWarningsForTests()
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    stderr.mockRestore()
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
    }
  })

  /** The structured warning lines written so far. */
  const warnings = () =>
    stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[settings warn] '))
      .map((line) => JSON.parse(line.slice('[settings warn] '.length)))

  it('logs one warning naming the setting, the value and the default in use', () => {
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = '1024b'

    expect(resolveMaxJsonBodyBytes()).toBe(DEFAULT_MAX_JSON_BODY_BYTES)

    expect(warnings()).toEqual([
      {
        level: 'warning',
        reason: 'limit_setting_ignored',
        setting: API_MAX_JSON_BODY_BYTES_ENV,
        value: '1024b',
        usingDefault: DEFAULT_MAX_JSON_BODY_BYTES,
      },
    ])
  })

  it('warns once, however many requests read the setting', () => {
    process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '30000ms'

    for (let i = 0; i < 50; i += 1) expect(resolveJsonBodyReadTimeoutMs()).toBe(DEFAULT_JSON_BODY_READ_TIMEOUT_MS)

    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatchObject({ setting: API_JSON_BODY_READ_TIMEOUT_MS_ENV, value: '30000ms' })
  })

  it('warns again when the value changes, and separately per setting', () => {
    process.env[API_MAX_QUESTION_LENGTH_ENV] = '200 chars'
    resolveMaxQuestionLength()
    resolveMaxQuestionLength()
    process.env[API_MAX_QUESTION_LENGTH_ENV] = '0'
    resolveMaxQuestionLength()
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = '4KB'
    resolveMaxJsonBodyBytes()

    expect(warnings().map((w) => [w.setting, w.value])).toEqual([
      [API_MAX_QUESTION_LENGTH_ENV, '200 chars'],
      [API_MAX_QUESTION_LENGTH_ENV, '0'],
      [API_MAX_JSON_BODY_BYTES_ENV, '4KB'],
    ])
    expect(warnings()[0].usingDefault).toBe(DEFAULT_MAX_QUESTION_LENGTH)
  })

  it.each(['0', '-5', '1e9', '0x10', '12.5', '+5', '99999999999999999999'])(
    '%p is ignored and warned about',
    (value) => {
      process.env[API_MAX_JSON_BODY_BYTES_ENV] = value

      expect(resolveMaxJsonBodyBytes()).toBe(DEFAULT_MAX_JSON_BODY_BYTES)
      expect(warnings()).toHaveLength(1)
    },
  )

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only spaces', '   '],
  ])('a setting that is %s gives the default without a warning', (_label, value) => {
    if (value !== undefined) process.env[API_MAX_JSON_BODY_BYTES_ENV] = value

    expect(resolveMaxJsonBodyBytes()).toBe(DEFAULT_MAX_JSON_BODY_BYTES)
    expect(warnings()).toEqual([])
  })

  it('a good setting is used without a warning, spaces trimmed as before', () => {
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = ' 2048 '

    expect(resolveMaxJsonBodyBytes()).toBe(2048)
    expect(warnings()).toEqual([])
  })

  it('a very long value is cut in the log line', () => {
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = 'x'.repeat(500)

    resolveMaxJsonBodyBytes()

    expect(warnings()[0].value).toBe(`${'x'.repeat(40)}…`)
  })
})
