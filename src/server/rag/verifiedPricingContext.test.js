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
  it('a cheapest question keeps the whole ranking', async () => {
    const { input } = await promptFor('cheapest campground near Tahoe')

    expect(input).toContain('Campgrounds ranked by lowest verified camping/site fee')
    expect(input).toMatch(/\d\. McArthur-Burney Falls State Park Campground — \$35\.00/)
    expect(input).toMatch(/\d\. Ice House Campground \(Ice House Reservoir\) — \$36\.00/)
  })

  it('says the ranking is partial and has to fit the rest of the question', async () => {
    const { input } = await promptFor('cheapest campground near Tahoe')

    expect(input).toMatch(/other campgrounds may cost less/i)
    expect(input).toMatch(/fits the rest of the question/i)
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
