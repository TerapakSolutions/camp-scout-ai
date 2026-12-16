/**
 * Formats retrieved knowledge documents into structured context for future LLM prompts.
 * No AI calls — plain text assembly only.
 */

import { getDocumentTypeLabel } from '../knowledgeSchema.js'
import {
  estimateTokenCount,
  truncateTextToTokenBudget,
} from '../../server/openai/promptLimits.js'
import type { RetrievalResult } from './knowledgeRetrieval.js'

export interface RetrievalContextSource {
  id: string
  title: string
  sourceUrl: string
  sourceName: string
  campgroundName?: string
  documentType: string
  relevanceScore: number
}

export interface RetrievalContext {
  promptContext: string
  sources: RetrievalContextSource[]
  sourceCount: number
  estimatedPromptTokens?: number
  contextTruncated?: boolean
}

/**
 * Builds a single source block.
 * @param {RetrievalResult} result
 * @param {number} index
 * @returns {string}
 */
function buildContextBlock(result, index) {
  const { document, sourceUrl, sourceName, campgroundName } = result
  const typeLabel = getDocumentTypeLabel(document.documentType)

  return [
    `### Source ${index + 1}: ${document.title}`,
    `Campground: ${campgroundName ?? document.campgroundId}`,
    `Type: ${typeLabel}`,
    `Source: ${sourceName} (${sourceUrl})`,
    '',
    document.content,
  ].join('\n')
}

export function buildRetrievalContext({
  question = '',
  results = [],
  maxContextTokens,
  pricingSection = '',
  verifiedSection = '',
}: {
  question?: string
  results?: RetrievalResult[]
  maxContextTokens?: number
  pricingSection?: string
  /** Curated official data (e.g. elevations). Goes after the question, outside maxContextTokens. */
  verifiedSection?: string
} = {}): RetrievalContext {
  const trimmedQuestion = question.trim()

  const sources = results.map((result) => ({
    id: result.document.id,
    title: result.document.title,
    sourceUrl: result.sourceUrl,
    sourceName: result.sourceName,
    campgroundName: result.campgroundName,
    documentType: result.document.documentType,
    relevanceScore: result.relevanceScore,
  }))

  if (results.length === 0) {
    const promptContext = trimmedQuestion
      ? `User question: ${trimmedQuestion}\n\nNo matching knowledge documents were found.`
      : ''

    return {
      promptContext,
      sources,
      sourceCount: 0,
      estimatedPromptTokens: estimateTokenCount(promptContext),
      contextTruncated: false,
    }
  }

  const contextBlocks = results.map((result, index) => buildContextBlock(result, index))

  let promptContext = [
    trimmedQuestion ? `User question: ${trimmedQuestion}` : null,
    '',
    'The following official campground knowledge may help answer the question:',
    '',
    contextBlocks.join('\n\n---\n\n'),
    pricingSection ? `\n\n---\n\n${pricingSection}` : null,
  ]
    .filter((line) => line !== null)
    .join('\n')

  let contextTruncated = false

  if (typeof maxContextTokens === 'number' && maxContextTokens > 0) {
    const cappedPrompt = truncateTextToTokenBudget(promptContext, maxContextTokens)
    promptContext = cappedPrompt.text
    contextTruncated = cappedPrompt.truncated
  }

  // Curated official data gets its own room, outside the document budget, right after the
  // question (Tier 1 on #133: inside the budget it pushed 2 of 3 documents out).
  if (verifiedSection) {
    const questionLine = trimmedQuestion ? `User question: ${trimmedQuestion}\n` : ''
    const rest = questionLine && promptContext.startsWith(questionLine) ? promptContext.slice(questionLine.length) : promptContext
    promptContext = `${questionLine}\n${verifiedSection}\n${rest}`
  }

  return {
    promptContext,
    sources,
    sourceCount: sources.length,
    estimatedPromptTokens: estimateTokenCount(promptContext),
    contextTruncated,
  }
}
