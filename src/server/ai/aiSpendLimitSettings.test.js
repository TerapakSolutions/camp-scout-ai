/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  AI_DAILY_BUDGET_USD_ENV,
  AI_DAILY_DOLLAR_LIMIT_ENV,
  AI_HOURLY_DOLLAR_LIMIT_ENV,
  AI_MAX_PROMPT_TOKENS_ENV,
  AI_MAX_REQUEST_COST_USD_ENV,
  AI_SLOW_REQUEST_MS_ENV,
  DEFAULT_DAILY_DOLLAR_LIMIT,
  resolveAiBudgetLimits,
  resolveMaxPromptTokensThreshold,
  resolveMaxRequestCostThreshold,
} from './aiConfig.js'
import {
  AI_INPUT_COST_PER_MILLION_ENV,
  AI_OUTPUT_COST_PER_MILLION_ENV,
  resolveModelPricing,
} from './aiCostCalculator.js'
import { checkAiLimitSettingsAtStartup } from './aiLimitSettingsAtStartup.js'
import {
  DEFAULT_MAX_CONTEXT_TOKENS,
  OPENAI_MAX_CONTEXT_TOKENS_ENV,
  OPENAI_MAX_OUTPUT_TOKENS_ENV,
  resolveMaxContextTokens,
  resolveMaxOutputTokens,
} from '../openai/promptLimits.js'
import { API_RATE_LIMIT_ASK_ENV, resolveRouteRateLimit } from '../api/apiProtection.js'
import { __resetIgnoredSettingWarningsForTests } from '../api/requestGuardrails.js'

/**
 * The settings that bound AI spend (the daily and hourly budgets, the per-request cost cap, token
 * limits, rate limits, the OpenAI price overrides) were read with parseInt/parseFloat, which read a
 * leading number and drop the rest, or give up, without a word. `AI_HOURLY_DOLLAR_LIMIT=$2` meant
 * no hourly cap at all, and nothing in the logs said so.
 *
 * Rule for this change: a set value never allows MORE spend than it did before. Each value read is
 * kept exactly as before (prod sets AI_DAILY_BUDGET_USD=1.00 and AI_MAX_REQUEST_COST_USD=0.01, and
 * those must not move), and a value that is not a clean number is now warned about once. The one
 * value that changes is a price override of 0: it made every OpenAI token free, so the dollar
 * budget could never trip. It is now ignored, and the model's real price is used.
 */
const NAMES = [
  AI_DAILY_BUDGET_USD_ENV,
  AI_DAILY_DOLLAR_LIMIT_ENV,
  AI_HOURLY_DOLLAR_LIMIT_ENV,
  AI_MAX_PROMPT_TOKENS_ENV,
  AI_MAX_REQUEST_COST_USD_ENV,
  AI_SLOW_REQUEST_MS_ENV,
  AI_INPUT_COST_PER_MILLION_ENV,
  AI_OUTPUT_COST_PER_MILLION_ENV,
  OPENAI_MAX_CONTEXT_TOKENS_ENV,
  OPENAI_MAX_OUTPUT_TOKENS_ENV,
  API_RATE_LIMIT_ASK_ENV,
  'AI_PROVIDER',
]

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

describe('the values prod sets today', () => {
  // These pass on main too: they pin that this change does not move a live cap.
  it('reads them exactly as before, and says nothing', () => {
    process.env[AI_DAILY_BUDGET_USD_ENV] = '1.00'
    process.env[AI_MAX_REQUEST_COST_USD_ENV] = '0.01'
    process.env[AI_MAX_PROMPT_TOKENS_ENV] = '2500'
    process.env[AI_SLOW_REQUEST_MS_ENV] = '8000'

    expect(resolveAiBudgetLimits().dailyDollarLimit).toBe(1)
    expect(resolveMaxRequestCostThreshold()).toBe(0.01)
    expect(resolveMaxPromptTokensThreshold()).toBe(2500)
    checkAiLimitSettingsAtStartup()

    expect(warnings()).toEqual([])
  })

  it('says nothing when a setting is not set', () => {
    checkAiLimitSettingsAtStartup()

    expect(warnings()).toEqual([])
  })
})

describe('a spend setting that is not a clean number', () => {
  it('keeps the number read from the front of it, and warns once', () => {
    process.env[AI_MAX_REQUEST_COST_USD_ENV] = '0.01 # cents'

    expect(resolveMaxRequestCostThreshold()).toBe(0.01)
    expect(resolveMaxRequestCostThreshold()).toBe(0.01)

    expect(warnings()).toEqual([
      { level: 'warning', reason: 'limit_setting_unclear', setting: AI_MAX_REQUEST_COST_USD_ENV, value: '0.01 # cents', using: 0.01 },
    ])
  })

  it('names "no limit" when an optional cap cannot be read at all', () => {
    process.env[AI_HOURLY_DOLLAR_LIMIT_ENV] = '$2'

    expect(resolveAiBudgetLimits().hourlyDollarLimit).toBeUndefined()

    expect(warnings()).toEqual([
      { level: 'warning', reason: 'limit_setting_unclear', setting: AI_HOURLY_DOLLAR_LIMIT_ENV, value: '$2', using: 'no limit' },
    ])
  })

  it('names the fallback when the daily budget cannot be read', () => {
    process.env[AI_DAILY_BUDGET_USD_ENV] = '$1'

    expect(resolveAiBudgetLimits().dailyDollarLimit).toBe(DEFAULT_DAILY_DOLLAR_LIMIT)

    expect(warnings()).toContainEqual(
      { level: 'warning', reason: 'limit_setting_unclear', setting: AI_DAILY_BUDGET_USD_ENV, value: '$1', using: 'next setting or default' },
    )
  })

  it('warns about a token or rate limit read only in part', () => {
    process.env[OPENAI_MAX_CONTEXT_TOKENS_ENV] = '1.5k'
    process.env[OPENAI_MAX_OUTPUT_TOKENS_ENV] = 'lots'
    process.env[API_RATE_LIMIT_ASK_ENV] = '10/min'

    expect(resolveMaxContextTokens()).toBe(1)
    expect(resolveMaxOutputTokens()).toBeGreaterThan(0)
    expect(resolveRouteRateLimit('/api/ask')).toBe(10)

    expect(warnings().map((w) => [w.setting, w.using])).toEqual([
      [OPENAI_MAX_CONTEXT_TOKENS_ENV, 1],
      [OPENAI_MAX_OUTPUT_TOKENS_ENV, 'default'],
      [API_RATE_LIMIT_ASK_ENV, 10],
    ])
  })

  it('does not warn about a clean token limit', () => {
    process.env[OPENAI_MAX_CONTEXT_TOKENS_ENV] = String(DEFAULT_MAX_CONTEXT_TOKENS)

    resolveMaxContextTokens()

    expect(warnings()).toEqual([])
  })
})

describe('an OpenAI price override', () => {
  it('ignores a price of 0, which would make every token free, and warns', () => {
    const realPrice = resolveModelPricing('gpt-4o-mini').inputCostPerMillion
    process.env[AI_INPUT_COST_PER_MILLION_ENV] = '0'

    expect(resolveModelPricing('gpt-4o-mini').inputCostPerMillion).toBe(realPrice)
    expect(realPrice).toBeGreaterThan(0)
    expect(warnings()).toEqual([
      { level: 'warning', reason: 'limit_setting_unclear', setting: AI_INPUT_COST_PER_MILLION_ENV, value: '0', using: 'model price' },
    ])
  })

  it('still uses a clean override, silently', () => {
    process.env[AI_OUTPUT_COST_PER_MILLION_ENV] = '0.6'

    expect(resolveModelPricing('gpt-4o-mini').outputCostPerMillion).toBe(0.6)
    expect(warnings()).toEqual([])
  })
})

describe('at startup', () => {
  it('warns about every unclear spend setting before the first request', () => {
    process.env[AI_DAILY_BUDGET_USD_ENV] = '1.00usd'
    process.env[AI_INPUT_COST_PER_MILLION_ENV] = '0'
    process.env[OPENAI_MAX_OUTPUT_TOKENS_ENV] = '800 tokens'
    process.env[API_RATE_LIMIT_ASK_ENV] = 'ten'

    checkAiLimitSettingsAtStartup()

    expect(warnings().map((w) => w.setting).sort()).toEqual(
      [AI_DAILY_BUDGET_USD_ENV, AI_INPUT_COST_PER_MILLION_ENV, OPENAI_MAX_OUTPUT_TOKENS_ENV, API_RATE_LIMIT_ASK_ENV].sort(),
    )
  })

  it('is called by the production server once it is listening', () => {
    const source = readFileSync(join(process.cwd(), 'server/production.mjs'), 'utf8')
    const listen = source.slice(source.indexOf('server.listen('))

    expect(source).toMatch(/require\('\.\.\/src\/server\/ai\/aiLimitSettingsAtStartup\.ts'\)/)
    expect(listen).toMatch(/checkAiLimitSettingsAtStartup\(\)/)
  })
})
