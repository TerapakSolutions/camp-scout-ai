/** @jest-environment node */
import { isElevationQuestion } from './campgroundElevation.js'
import { generateGroundedAnswer } from '../../server/rag/groundedAnswerGenerator.js'

/**
 * Tier 1 follow-ups on #134 and #135: "how high is" also caught non-elevation questions ("how high
 * is the fire danger"), which then got the elevation rules and, since #135, four unrelated
 * elevation sources; and a question about ONE selected campground still got every campground's
 * elevation and source.
 */
describe('which questions are about a campground\'s elevation', () => {
  it.each([
    'how high is Donner?',
    'how high up is Manzanita Lake campground',
    'how high is the campground at Silver Lake?',
    'need the highest elevation campground you have.',
    'what is the elevation at Upper Pines?',
  ])('yes: %s', (q) => expect(isElevationQuestion(q)).toBe(true))

  it.each([
    'how high is the fire danger at Donner?',
    'how high are the fees at Donner?',
    'how high is the river at Standish-Hickey right now?',
    'how high is the risk of bears at Upper Pines?',
    "what's the elevation gain on the Fern Canyon trail?",
    'elevation change on the Burney Falls loop',
  ])('no: %s', (q) => expect(isElevationQuestion(q)).toBe(false))
})

const ask = async (question, campgroundId = '') => {
  const sent = {}
  const provider = { name: 'fake', generateAnswer: async (r) => { Object.assign(sent, r); return { text: 'stub', model: 'stub' } } }
  const result = await generateGroundedAnswer({ question, campgroundId, answerProvider: provider })
  return { sent, result }
}

describe('a question about one selected campground', () => {
  it('gets only that campground\'s elevation, and only its source', async () => {
    const { sent, result } = await ask('what is the elevation at Upper Pines?', 'yosemite-upper-pines')

    expect(sent.input).toContain('Upper Pines Campground (Yosemite NP) — 4,000 ft (campground elevation)')
    expect(sent.input).not.toContain('Silver Lake West Campground — 7,200 ft')
    const detailed = result.sources.filter((s) => s.detail)
    expect(detailed).toEqual([
      expect.objectContaining({ sourceUrl: 'https://www.recreation.gov/camping/campgrounds/232447', detail: 'Elevation: Upper Pines Campground (Yosemite NP)' }),
    ])
  })

  it('says plainly when the selected campground has no verified elevation, and adds no source', async () => {
    const { sent, result } = await ask('what is the elevation at Van Damme?', 'van-damme-sp')

    expect(sent.input).toMatch(/No verified elevation on file for Van Damme[^\n]*\./)
    expect(sent.input).not.toContain('Silver Lake West Campground — 7,200 ft')
    expect(result.sources.some((s) => s.detail)).toBe(false)
  })

  it('still ranks every campground when none is selected', async () => {
    const { sent, result } = await ask('need the highest elevation campground you have.')

    expect(sent.input).toContain('1. Silver Lake West Campground — 7,200 ft')
    expect(result.sources.filter((s) => s.detail)).toHaveLength(4)
  })
})

describe('a non-elevation "how high" question', () => {
  it('gets no elevation section and no elevation sources', async () => {
    const { sent, result } = await ask('how high is the fire danger at Donner?')

    expect(sent.input).not.toContain('Verified campground elevations')
    expect(result.sources.some((s) => s.detail)).toBe(false)
  })
})
