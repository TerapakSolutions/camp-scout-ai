/** @jest-environment node */
import { CAMPGROUND_ELEVATIONS, buildVerifiedElevationPromptSection, isElevationQuestion } from './campgroundElevation.js'
import { campgrounds } from '../campgrounds.js'
import { buildRetrievalContext } from './retrievalContext.js'
import { estimateTokenCount } from '../../server/openai/promptLimits.js'
import { generateGroundedAnswer } from '../../server/rag/groundedAnswerGenerator.js'

/**
 * Tier 1 on #133: the elevation section (~480 tokens, quotes and 18 names included) went inside
 * the 2,000-token document budget (prod leaves OPENAI_MAX_CONTEXT_TOKENS unset), so the owner's
 * question kept 1 of 3 retrieved documents instead of 3. The section now has its own room and is
 * compact; the quotes stay in campgroundElevation.ts as the record.
 */
const stub = () => {
  const sent = {}
  return { sent, provider: { name: 'fake', generateAnswer: async (r) => { Object.assign(sent, r); return { text: 'stub', model: 'stub' } } } }
}
const sourceBlocks = (input) => (input.match(/### Source \d+:/g) || []).length

describe('the documents keep their full budget on an elevation question', () => {
  it("keeps all 3 retrieved documents for the owner's question", async () => {
    const withSection = stub()
    await generateGroundedAnswer({ question: 'need the highest elevation campground you have.', campgroundId: '', answerProvider: withSection.provider })

    expect(withSection.sent.input).toContain('Verified campground elevations')
    expect(sourceBlocks(withSection.sent.input)).toBe(3)
  })

  it('a cut context still holds the whole section, after the question', () => {
    const section = buildVerifiedElevationPromptSection()
    const context = buildRetrievalContext({
      question: 'q',
      results: [{ document: { id: 'd', title: 'T', documentType: 'description', content: 'x '.repeat(5000) }, sourceName: 'S', sourceUrl: 'https://e', campgroundName: 'C', relevanceScore: 1 }],
      verifiedSection: section,
      maxContextTokens: 600,
    })
    expect(context.contextTruncated).toBe(true)
    expect(context.promptContext.startsWith(`User question: q\n\n${section}\n`)).toBe(true)
    expect(estimateTokenCount(context.promptContext)).toBeLessThanOrEqual(600 + estimateTokenCount(section) + 5)
  })
})

describe('the compact section', () => {
  const section = buildVerifiedElevationPromptSection()

  it('fits in 200 tokens', () => {
    expect(estimateTokenCount(section)).toBeLessThanOrEqual(200)
  })

  it('keeps number, what it measures and source per campground, but not the quotes', () => {
    for (const e of CAMPGROUND_ELEVATIONS) {
      expect(section).toContain(e.campgroundName)
      expect(section).toContain(e.sourceName)
      expect(section).not.toContain(e.quote)
    }
    expect(section).toContain("Silver Lake West Campground — 7,200 ft (the lake's elevation)")
  })

  it('says how many have no verified elevation, without listing all their names', () => {
    const missing = campgrounds.length - CAMPGROUND_ELEVATIONS.length
    expect(section).toContain(`Any campground not listed here has no verified elevation on file (${missing} of ${campgrounds.length}).`)
    expect(section).not.toContain('Bothe-Napa')
  })
})

describe('more ways to ask', () => {
  it.each([
    'which is the highest campground?',
    'lowest campground you have',
    'how high is Donner?',
    'how many feet up is Manzanita Lake?',
  ])('true for %s', (q) => expect(isElevationQuestion(q)).toBe(true))

  it.each([
    'highest rated campground',
    'how highly rated is Donner?',
    'is it high season at Donner?',
    "what's the lowest campground fee?",
    'lowest campground price near Tahoe',
  ])(
    'false for %s',
    (q) => expect(isElevationQuestion(q)).toBe(false),
  )
})

describe('a question about one campground', () => {
  it('sends the section and keeps the selected campground\'s documents', async () => {
    const { sent, provider } = stub()
    await generateGroundedAnswer({ question: 'what is the elevation at Upper Pines?', campgroundId: 'yosemite-upper-pines', answerProvider: provider })

    expect(sent.input).toContain('Upper Pines Campground (Yosemite NP) — 4,000 ft (campground elevation)')
    expect(sourceBlocks(sent.input)).toBeGreaterThan(0)
    expect(sent.input).toMatch(/### Source 1: [^\n]*Upper Pines/)
  })
})
