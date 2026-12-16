/** @jest-environment node */
import { detectContradictions } from './contradictionDetection.js'
import { generateGroundedAnswer } from './groundedAnswerGenerator.js'

/**
 * Prod, 2026-12-15: "need the highest elevation campground you have." got a "Conflicting official
 * sources detected: dogs allowed" warning. Both statements came from ONE document, Donner's rules
 * page: "Yes: Dogs are allowed …" and "Dogs are not allowed in the visitor center, on the half-mile
 * Nature Trail, or China Cove Beach." That is one scoped rule, not two sources disagreeing.
 *
 * A conflict now needs two DIFFERENT documents about the SAME campground. Two campgrounds with
 * different dog rules are two policies, not a conflict. Two documents about one campground that
 * disagree still warn (contradictionDetection.test.js, unchanged).
 */
const doc = (id, campgroundId, content, sourceName = 'California State Parks') => ({
  document: { id, title: id, content, documentType: 'rules', campgroundId },
  relevanceScore: 20,
  sourceUrl: `https://example.com/${id}`,
  sourceName,
})

describe('what counts as a contradiction', () => {
  it('does not warn when one document both allows dogs and limits where they may go', () => {
    const warning = detectContradictions([
      doc('donner-rules', 'donner', 'Yes: Dogs are allowed in the campground. Dogs are not allowed in the visitor center or on the Nature Trail.'),
      doc('donner-description', 'donner', 'The park sits at about 6,000 feet.'),
    ])

    expect(warning).toBeNull()
  })

  it('does not warn when two different campgrounds have different dog rules', () => {
    const warning = detectContradictions([
      doc('a-rules', 'campground-a', 'Dogs are allowed on leash in the campground.'),
      doc('b-rules', 'campground-b', 'Dogs are not allowed in the campground.'),
    ])

    expect(warning).toBeNull()
  })

  it('still warns when two documents about the same campground disagree', () => {
    // Passes on main too, by design: this is the case the warning exists for.
    const warning = detectContradictions([
      doc('a-rules', 'campground-a', 'Dogs are allowed on leash in the campground.'),
      doc('a-alert', 'campground-a', 'Dogs are not allowed in the campground this season.', 'National Park Service'),
    ])

    expect(warning?.topic).toBe('Dogs allowed')
    expect(warning?.conflictingSources.map((s) => s.citationId).sort()).toEqual(['a-alert', 'a-rules'])
  })

  it('still warns when a third document about the same campground disagrees with a mixed one', () => {
    const warning = detectContradictions([
      doc('a-rules', 'campground-a', 'Dogs are allowed in the campground. Dogs are not allowed on the beach.'),
      doc('a-alert', 'campground-a', 'No dogs in the campground this season.'),
    ])

    expect(warning?.topic).toBe('Dogs allowed')
  })
})

describe("the owner's question, through the real answer pipeline", () => {
  it('gets no dogs warning and no "Note:" line', async () => {
    const provider = { name: 'fake', generateAnswer: async () => ({ text: 'Donner is about 6,000 feet.', model: 'stub' }) }

    const result = await generateGroundedAnswer({
      question: 'need the highest elevation campground you have.',
      campgroundId: '',
      answerProvider: provider,
    })

    expect(result.status).toBe('success')
    expect(result.contradictionWarning ?? null).toBeNull()
    expect(result.answer).not.toContain('Note: Official sources disagree')
  })
})
