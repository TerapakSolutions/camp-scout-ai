/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
  API_MAX_CAMPGROUND_ID_LENGTH_ENV,
  API_MAX_JSON_BODY_BYTES_ENV,
  API_MAX_QUESTION_LENGTH_ENV,
  API_MAX_TOP_DOCUMENT_COUNT_ENV,
  DEFAULT_MAX_QUESTION_LENGTH,
  MAX_JSON_BODY_READ_TIMEOUT_MS,
  __resetIgnoredSettingWarningsForTests,
  checkLimitSettingsAtStartup,
  resolveJsonBodyReadTimeoutMs,
} from './requestGuardrails.js'

/**
 * #125 warns when a limit setting is set but ignored, but only on the first request that reads it:
 * a server started with two bad settings logged nothing at boot (Tier 2 review of #125). A bad deploy
 * looked clean in its startup logs. The server now reads every limit once when it starts.
 *
 * It also warns when the read timeout is set above the 300 000 ms it is capped at, the same "the limit
 * you set is not the limit you get" problem (Tier 1 and Tier 2 reviews of #125).
 */
const NAMES = [
  API_MAX_QUESTION_LENGTH_ENV,
  API_MAX_TOP_DOCUMENT_COUNT_ENV,
  API_MAX_CAMPGROUND_ID_LENGTH_ENV,
  API_MAX_JSON_BODY_BYTES_ENV,
  API_JSON_BODY_READ_TIMEOUT_MS_ENV,
]

describe('limit settings at startup', () => {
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

  const warnings = () =>
    stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[settings warn] '))
      .map((line) => JSON.parse(line.slice('[settings warn] '.length)))

  it('reads every limit once, so each bad setting is warned about before any request', () => {
    for (const name of NAMES) process.env[name] = 'oops'

    checkLimitSettingsAtStartup()

    expect(warnings().map((w) => w.setting).sort()).toEqual([...NAMES].sort())
  })

  it('a setting warned about at startup is not warned about again on a request', () => {
    process.env[API_MAX_QUESTION_LENGTH_ENV] = '200 chars'

    checkLimitSettingsAtStartup()
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatchObject({ setting: API_MAX_QUESTION_LENGTH_ENV, usingDefault: DEFAULT_MAX_QUESTION_LENGTH })

    checkLimitSettingsAtStartup()
    expect(warnings()).toHaveLength(1)
  })

  it('good or unset settings give no warning at startup', () => {
    process.env[API_MAX_JSON_BODY_BYTES_ENV] = '2048'
    process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = String(MAX_JSON_BODY_READ_TIMEOUT_MS)

    checkLimitSettingsAtStartup()

    expect(warnings()).toEqual([])
  })

  describe('a read timeout above the cap', () => {
    it('is capped, as before, and warned about once', () => {
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '600000'

      for (let i = 0; i < 5; i += 1) expect(resolveJsonBodyReadTimeoutMs()).toBe(MAX_JSON_BODY_READ_TIMEOUT_MS)

      expect(warnings()).toEqual([
        {
          level: 'warning',
          reason: 'limit_setting_capped',
          setting: API_JSON_BODY_READ_TIMEOUT_MS_ENV,
          value: '600000',
          using: MAX_JSON_BODY_READ_TIMEOUT_MS,
        },
      ])
    })

    it('exactly at the cap is used without a warning', () => {
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = String(MAX_JSON_BODY_READ_TIMEOUT_MS)

      expect(resolveJsonBodyReadTimeoutMs()).toBe(MAX_JSON_BODY_READ_TIMEOUT_MS)
      expect(warnings()).toEqual([])
    })

    it('is reported at startup', () => {
      process.env[API_JSON_BODY_READ_TIMEOUT_MS_ENV] = '900000'

      checkLimitSettingsAtStartup()

      expect(warnings()).toHaveLength(1)
      expect(warnings()[0]).toMatchObject({ reason: 'limit_setting_capped', value: '900000' })
    })
  })

  describe('the production server', () => {
    const source = readFileSync(join(__dirname, '../../../server/production.mjs'), 'utf8')

    it('requires the check through createRequire, like the other server modules', () => {
      expect(source).toMatch(
        /const \{[^}]*\bcheckLimitSettingsAtStartup\b[^}]*\} = require\('\.\.\/src\/server\/api\/requestGuardrails\.ts'\)/,
      )
    })

    it('calls it once, when the server starts listening', () => {
      const listen = source.indexOf('server.listen(')
      expect(listen).toBeGreaterThan(-1)
      const calls = [...source.matchAll(/checkLimitSettingsAtStartup\(\)/g)].map((m) => m.index)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toBeGreaterThan(listen)
    })
  })
})
