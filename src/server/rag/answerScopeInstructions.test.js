/** @jest-environment node */
import { buildGroundedAnswerInstructions, generateGroundedAnswer } from './groundedAnswerGenerator.js'

/**
 * Prod, 2026-12-15, "need the highest elevation campground you have.": the model got 3 excerpts,
 * all about Donner, and answered "only one campground is available". Nothing told it the excerpts
 * are a selection; Camp Scout covers 23 campgrounds. Its answer also said "According to the
 * California State Parks" in almost every sentence, because rule 2's example repeated the name once
 * per excerpt ("According to the California State Parks, the California State Parks, the …").
 *
 * These tests check what the code SENDS the model. What the model writes is checked by asking the
 * question again after the deploy.
 */
const source = (sourceName, campgroundName) => ({ sourceName, sourceUrl: 'https://example.com', campgroundName })

describe('the example of how to name a source', () => {
  it('names each organization once', () => {
    const instructions = buildGroundedAnswerInstructions(3, 'factual', [], [
      source('California State Parks', 'Donner Memorial State Park Campground'),
      source('California State Parks', 'Donner Memorial State Park Campground'),
      source('California State Parks', 'Donner Memorial State Park Campground'),
    ])

    expect(instructions).toContain('According to the California State Parks…')
    expect(instructions).not.toMatch(/California State Parks, the California State Parks/)
  })

  it('still lists different organizations', () => {
    const instructions = buildGroundedAnswerInstructions(2, 'factual', [], [
      source('California State Parks', 'A'),
      source('National Park Service', 'B'),
    ])

    expect(instructions).toContain('According to the California State Parks, the National Park Service…')
  })

  it('asks for a source name once per paragraph, not in every sentence', () => {
    const instructions = buildGroundedAnswerInstructions(1, 'factual', [], [source('California State Parks', 'A')])

    expect(instructions).toMatch(/once per paragraph/)
  })
})

describe('what the excerpts cover', () => {
  it('says the excerpts are a selection, and names the campgrounds they cover', () => {
    const instructions = buildGroundedAnswerInstructions(3, 'factual', [], [
      source('California State Parks', 'Donner Memorial State Park Campground'),
      source('California State Parks', 'Donner Memorial State Park Campground'),
      source('National Park Service', 'Upper Pines Campground (Yosemite NP)'),
    ])

    expect(instructions).toMatch(/not the full list of campgrounds/)
    expect(instructions).toMatch(/Never say a campground is the only one/)
    expect(instructions).toContain('Donner Memorial State Park Campground and Upper Pines Campground (Yosemite NP)')
    expect(instructions).toMatch(/covers only Donner Memorial State Park Campground and Upper Pines/)
  })
})

describe("the owner's question, through the real answer pipeline", () => {
  // Since the elevation table (feat/campground-elevation), an elevation question's ranking covers the
  // campgrounds in that table, not the retrieved excerpts (all Donner). The excerpt-names path is
  // still pinned by 'says the excerpts are a selection, and names the campgrounds they cover'.
  it('sends instructions that say the excerpts are not the full list, and scope the ranking to the elevation table', async () => {
    let sent
    const provider = { name: 'fake', generateAnswer: async (request) => { sent = request; return { text: 'stub', model: 'stub' } } }

    await generateGroundedAnswer({ question: 'need the highest elevation campground you have.', campgroundId: '', answerProvider: provider })

    expect(sent.instructions).toMatch(/not the full list of campgrounds/)
    expect(sent.instructions).toMatch(/covers only the campgrounds in the verified campground elevations section/)
    expect(sent.instructions).not.toMatch(/covers only Donner/)
    expect(sent.instructions).not.toMatch(/California State Parks, the California State Parks/)
  })
})
