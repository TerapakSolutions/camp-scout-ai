import { resolveRouteRateLimit } from '../api/apiProtection.js'
import { resolveMaxContextTokens, resolveMaxOutputTokens } from '../openai/promptLimits.js'
import {
  resolveAiBudgetLimits,
  resolveMaxPromptTokensThreshold,
  resolveMaxRequestCostThreshold,
  resolveSlowRequestMsThreshold,
} from './aiConfig.js'
import { checkPriceOverrideSettings } from './aiCostCalculator.js'

/**
 * Reads every setting that bounds AI spend once, so one that is not a clean number is warned about
 * in the startup logs instead of on the first request that reads it. The production server calls
 * this when it starts listening, after the request limit check. Each warning is written once per
 * setting and value.
 */
export function checkAiLimitSettingsAtStartup(): void {
  resolveAiBudgetLimits()
  resolveMaxPromptTokensThreshold()
  resolveMaxRequestCostThreshold()
  resolveSlowRequestMsThreshold()
  resolveMaxContextTokens()
  resolveMaxOutputTokens()
  resolveRouteRateLimit('/api/ask')
  resolveRouteRateLimit('/api/summary')
  checkPriceOverrideSettings()
}
