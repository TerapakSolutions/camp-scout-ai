/** @jest-environment node */
import { generateGroundedAnswer } from './groundedAnswerGenerator.js'
import { estimateTokenCount } from '../openai/promptLimits.js'

/**
 * The verified prices were added after the retrieved documents and then cut off by the context
 * limit, so the AI answered price questions without them. Real questions, real documents.
 */
async function promptFor(question) {
  const requests = []
  const answerProvider = {
    name: 'fake',
    generateAnswer: async (request) => {
      requests.push(request)
      return { text: 'stub', model: 'stub' }
    },
  }
  await generateGroundedAnswer({ question, answerProvider, maxContextTokens: 2000 })
  expect(requests).toHaveLength(1)
  return requests[0]
}

describe('verified prices in the prompt', () => {
  it.each([
    'cheapest campground near Tahoe',
    'What is the cheapest campground?',
    'Which is cheaper, Emerald Bay or Ice House?',
    // Nothing retrieved for this one states a fee.
    'Which is cheaper, Yosemite or Lassen?',
  ])('"%s" gets every campground with a known rate, cheapest first', async (question) => {
    const { input } = await promptFor(question)
    const ranking = input.slice(input.indexOf('Campgrounds ranked by')).match(/^\d\. .+ — \$\d+\.\d\d/gm)

    expect(ranking).toHaveLength(4)
    expect(ranking.slice(0, 3).join('\n')).toMatch(/McArthur-Burney Falls.* — \$35\.00/)
    expect(ranking.slice(0, 3).join('\n')).toMatch(/Eagle Point Campground \(Emerald Bay SP\) — \$35\.00/)
    expect(ranking.slice(0, 3).join('\n')).toMatch(/Samuel P\. Taylor.* — \$35\.00/)
    expect(ranking[3]).toMatch(/Ice House Campground.* — \$36\.00/)
  })

  it('says the ranking is partial and has to fit the rest of the question', async () => {
    const { input } = await promptFor('cheapest campground near Tahoe')

    expect(input).toMatch(/other campgrounds may cost less/i)
    expect(input).toMatch(/fits the rest of the question/i)
    // Three campgrounds are $35.
    expect(input).toMatch(/same rate are tied/i)
  })

  it('says a campground outside the ranking has no rate on file', async () => {
    const { input } = await promptFor('Which is cheaper, Donner or Yosemite?')

    expect(input).toMatch(/not listed in this ranking has no campsite rate on file/i)
  })

  it('scopes the answer to the ranking, not to the retrieved campgrounds', async () => {
    const { instructions } = await promptFor('cheapest campground near Tahoe')

    expect(instructions).toMatch(/your answer covers only the campgrounds ranked by campsite rate/)
    expect(instructions).not.toMatch(/covers only [^.]*Donner/)
  })

  it('scopes an answer about price and elevation to both lists', async () => {
    const { instructions } = await promptFor('cheapest campground near Tahoe at high elevation')

    expect(instructions).toMatch(/covers only the campgrounds ranked by campsite rate and those in the verified campground elevations section/)
  })

  it.each([
    'cheapest campground near Tahoe',
    'cheapest campground near Tahoe at high elevation',
  ])('lists each page once for "%s"', async (question) => {
    const { sources } = await generateGroundedAnswer({
      question,
      answerProvider: { name: 'fake', generateAnswer: async () => ({ text: 'stub', model: 'stub' }) },
    })

    expect(new Set(sources.map((s) => s.sourceUrl)).size).toBe(sources.length)
  })

  it('lists the page a ranked rate came from, even when that page was not retrieved', async () => {
    const { sources, citations } = await generateGroundedAnswer({
      question: 'cheapest campground near Tahoe',
      answerProvider: { name: 'fake', generateAnswer: async () => ({ text: 'stub', model: 'stub' }) },
    })

    expect(citations.some((c) => c.campgroundName?.includes('Emerald Bay'))).toBe(false)
    expect(sources.filter((s) => s.detail === 'Campsite rate: Eagle Point Campground (Emerald Bay SP)')).toHaveLength(1)
  })

  it('lets the AI quote an amount the list leaves out', async () => {
    const { input } = await promptFor('What is the senior rate at Samuel P. Taylor?')

    expect(input).toContain('Senior Campsite Rate: $33')
    expect(input).toMatch(/may also quote an amount stated in the excerpts/)
  })

  it('a fee question about one campground keeps its prices', async () => {
    const { input } = await promptFor('What are the fees at Emerald Bay?')

    expect(input).toMatch(/Eagle Point Campground \(Emerald Bay SP\) \(rules\): nightly rate \$35\.00/)
  })

  it('leaves the documents their full budget, and tells the provider how much was added', async () => {
    const { input, extraContextTokens } = await promptFor('cheapest campground near Tahoe')
    const section = input.slice(input.indexOf('Verified pricing'), input.indexOf('The following official campground knowledge'))

    expect(extraContextTokens).toBeGreaterThanOrEqual(estimateTokenCount(section))
    // The provider cuts the prompt at the limit plus the extra: nothing may be lost there.
    expect(estimateTokenCount(input)).toBeLessThanOrEqual(2000 + extraContextTokens)
    expect(estimateTokenCount(input)).toBeGreaterThan(2000)
  })

  it('adds nothing to a question that is not about price', async () => {
    const { input, extraContextTokens } = await promptFor('Are dogs allowed at Donner?')

    expect(input).not.toContain('Verified pricing')
    expect(extraContextTokens).toBe(0)
  })
})
