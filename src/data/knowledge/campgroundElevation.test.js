/** @jest-environment node */
import {
  CAMPGROUND_ELEVATIONS,
  buildVerifiedElevationPromptSection,
  isElevationQuestion,
} from './campgroundElevation.js'
import { campgrounds } from '../campgrounds.js'
import { buildRetrievalContext } from './retrievalContext.js'
import { generateGroundedAnswer } from '../../server/rag/groundedAnswerGenerator.js'

/**
 * Prod, 2026-12-15, "need the highest elevation campground you have.": retrieval returned 3 Donner
 * documents, so the model could only talk about Donner. Only 2 of the 23 knowledge documents state
 * a campground elevation at all. Elevations now come from a curated table: every number is copied
 * from an official page, with the sentence and URL kept beside it. The model never supplies one.
 */
const OFFICIAL_HOST = /^https:\/\/(www\.)?(nps\.gov|parks\.ca\.gov|fs\.usda\.gov|recreation\.gov|eid\.org|pge\.com)\//

describe('the elevation table', () => {
  it('only holds campgrounds Camp Scout lists', () => {
    const ids = new Set(campgrounds.map((c) => c.id))
    for (const entry of CAMPGROUND_ELEVATIONS) expect(ids.has(entry.campgroundId)).toBe(true)
  })

  it('uses each campground\'s name exactly as Camp Scout lists it', () => {
    for (const entry of CAMPGROUND_ELEVATIONS) {
      expect(entry.campgroundName).toBe(campgrounds.find((c) => c.id === entry.campgroundId).name)
    }
  })

  it('every number is a whole number of feet and appears in the quoted official sentence', () => {
    expect(CAMPGROUND_ELEVATIONS.length).toBeGreaterThan(0)
    for (const entry of CAMPGROUND_ELEVATIONS) {
      expect(Number.isInteger(entry.elevationFt)).toBe(true)
      expect(entry.sourceUrl).toMatch(OFFICIAL_HOST)
      expect(entry.quote.replace(/,/g, '')).toContain(String(entry.elevationFt))
      expect(entry.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('holds the 5 official elevations found on 2026-12-15, each marked with what it measures', () => {
    const got = Object.fromEntries(CAMPGROUND_ELEVATIONS.map((e) => [e.campgroundId, [e.elevationFt, e.kind]]))
    expect(got).toEqual({
      'silver-lake-west': [7200, 'lake'],
      'donner-memorial': [6000, 'park'],
      'lassen-manzanita-lake': [5900, 'campground'],
      'ice-house-reservoir': [5500, 'campground'],
      'yosemite-upper-pines': [4000, 'campground'],
    })
  })

  it('leaves out Sugar Pine Point while its official link opens the wrong park', () => {
    expect(campgrounds.find((c) => c.id === 'sugar-pine-point').sourceUrl).toBe('https://www.parks.ca.gov/?page_id=504')
    expect(CAMPGROUND_ELEVATIONS.some((e) => e.campgroundId === 'sugar-pine-point')).toBe(false)
  })

  it('has Donner at about 6,000 feet, from its park page', () => {
    const donner = CAMPGROUND_ELEVATIONS.find((e) => e.campgroundId === 'donner-memorial')
    expect(donner).toMatchObject({ elevationFt: 6000, sourceUrl: 'https://www.parks.ca.gov/?page_id=503' })
  })

  it('never takes a park range or a trail climb as an elevation', () => {
    const ids = CAMPGROUND_ELEVATIONS.map((e) => e.campgroundId)
    for (const entry of CAMPGROUND_ELEVATIONS) {
      expect(entry.quote).not.toMatch(/ranging from|elevation (change|gain|climb)|drops \d/i)
    }
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('isElevationQuestion', () => {
  it.each([
    'need the highest elevation campground you have.',
    'Which campground is at the highest altitude?',
    'what is the elevation at Donner?',
    'lowest elevation camping near the coast',
    'how many feet above sea level is Upper Pines',
  ])('true for %s', (q) => expect(isElevationQuestion(q)).toBe(true))

  it.each([
    'what is the cheapest campground ?',
    'highest rated campground',
    'Are dogs allowed at this campground?',
    'Summarize the reservation rules in plain English.',
  ])('false for %s', (q) => expect(isElevationQuestion(q)).toBe(false))
})

describe('the verified elevation section', () => {
  const section = buildVerifiedElevationPromptSection()

  it('ranks every listed campground from highest to lowest, with its source', () => {
    const ranked = [...CAMPGROUND_ELEVATIONS].sort((a, b) => b.elevationFt - a.elevationFt)
    let last = -1
    for (const entry of ranked) {
      const at = section.indexOf(`${entry.campgroundName} — ${entry.elevationFt.toLocaleString('en-US')} ft`)
      expect(at).toBeGreaterThan(last)
      last = at
    }
  })

  // Since the context-budget fix, the rest are counted, not named (see elevationContextBudget.test.js).
  it('says how many of the campgrounds publish an elevation, without claiming the rest have none', () => {
    expect(section).toContain('has no verified elevation on file')
    expect(section).not.toMatch(/No official elevation published/)
    expect(section).toContain(`${CAMPGROUND_ELEVATIONS.length} of ${campgrounds.length} campgrounds`)
  })

  it('goes before the documents, and a cut context keeps it', () => {
    const context = buildRetrievalContext({
      question: 'q',
      results: [{ document: { id: 'd', title: 'T', documentType: 'description', content: 'x '.repeat(5000) }, sourceName: 'S', sourceUrl: 'https://e', campgroundName: 'C', relevanceScore: 1 }],
      verifiedSection: section,
      maxContextTokens: 600,
    })
    expect(context.contextTruncated).toBe(true)
    expect(context.promptContext).toContain('Verified campground elevations')
  })
})

describe("the owner's question, through the real answer pipeline", () => {
  const stub = () => {
    const sent = {}
    return { sent, provider: { name: 'fake', generateAnswer: async (request) => { Object.assign(sent, request); return { text: 'stub', model: 'stub' } } } }
  }

  it('sends the verified elevation ranking and the elevation rules', async () => {
    const { sent, provider } = stub()
    await generateGroundedAnswer({ question: 'need the highest elevation campground you have.', campgroundId: '', answerProvider: provider })

    expect(sent.input).toContain('Verified campground elevations')
    expect(sent.input).toContain('1. Silver Lake West Campground — 7,200 ft (the lake\'s elevation)')
    expect(sent.input).toContain("Donner Memorial State Park Campground — 6,000 ft (the park's elevation)")
    expect(sent.input).toContain('5 of 23 campgrounds publish one')
    expect(sent.instructions).toMatch(/use ONLY the elevations in the verified campground elevations section/)
    // Pinned here since trail questions left the elevation path: mixed questions still need it.
    expect(sent.instructions).toMatch(/Trail climbs, park ranges and peaks stated in the excerpts may be cited as stated/)
    // Rule 11 used to name only the retrieved excerpts (all Donner) as what a ranking covers,
    // contradicting the elevation section's 5 campgrounds.
    expect(sent.instructions).not.toMatch(/covers only Donner/)
    expect(sent.instructions).toMatch(/covers only the campgrounds in the verified campground elevations section/)
  })

  it('still lets a trail question use the trail climb its document states', async () => {
    const { sent, provider } = stub()
    await generateGroundedAnswer({ question: "what's the elevation gain on the Fern Canyon trail at Van Damme?", campgroundId: '', answerProvider: provider })

    // Since the elevation check was narrowed, "elevation gain" is a trail's climb, not an elevation
    // question: no elevation rule or section restricts the answer to the table.
    expect(sent.instructions).not.toMatch(/use ONLY the elevations in the verified campground elevations section/)
    expect(sent.input).not.toContain('Verified campground elevations')
  })

  it('leaves other questions alone', async () => {
    const { sent, provider } = stub()
    await generateGroundedAnswer({ question: 'Are dogs allowed at Donner?', campgroundId: '', answerProvider: provider })

    expect(sent.input).not.toContain('Verified campground elevations')
    expect(sent.instructions).not.toMatch(/verified campground elevations section/)
  })
})
