import {
  buildVerifiedPricingPromptSection,
  extractAllCampgroundPricing,
  extractFeesFromContent,
  extractCampgroundPricingFromResult,
  hasSufficientPricingForCheapestComparison,
  rankCampgroundsByCampingFee,
  sortResultsForPriceQuestion,
} from './campgroundPricing'
import { getAllKnowledgeDocuments } from './documents'

describe('campgroundPricing', () => {
  it('extracts explicit camping site fees from reservation content', () => {
    const fees = extractFeesFromContent(
      'Single site fee is $36. Double site fee is $72. Reservations are handled through Recreation.gov.',
    )

    expect(fees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amountUsd: 36, feeType: 'camping', label: 'single site fee' }),
        expect.objectContaining({ amountUsd: 72, feeType: 'camping', label: 'double site fee' }),
      ]),
    )
  })

  it('extracts day-use fees separately from camping fees', () => {
    const fees = extractFeesFromContent(
      'There is a $10 vehicle day-use fee. For camping reservations and fees, please visit www.reservecalifornia.com.',
    )

    expect(fees).toEqual([
      expect.objectContaining({ amountUsd: 10, feeType: 'day_use', label: 'day-use fee' }),
    ])
    expect(fees.some((fee) => fee.feeType === 'camping')).toBe(false)
  })

  describe('extra-vehicle charges', () => {
    const campingAmounts = (content) => extractFeesFromContent(content)
      .filter((fee) => fee.feeType === 'camping')
      .map((fee) => fee.amountUsd)
    const officialText = (campgroundId) => getAllKnowledgeDocuments()
      .filter((document) => document.campgroundId === campgroundId)
      .map((document) => document.content)
      .join('\n')

    it("keeps McArthur-Burney Falls at its campsite rate, not its extra-vehicle charge", () => {
      const fees = extractFeesFromContent(officialText('mcarthur-burney-falls'))

      expect(campingAmounts(officialText('mcarthur-burney-falls'))).toEqual([35])
      expect(fees).toContainEqual(
        expect.objectContaining({ amountUsd: 10, feeType: 'supplemental', label: 'additional vehicle fee' }),
      )
    })

    it('gives Clear Lake no nightly rate, because its page states only the extra-vehicle charge', () => {
      const fees = extractFeesFromContent(officialText('clear-lake-sp'))

      expect(campingAmounts(officialText('clear-lake-sp'))).toEqual([])
      expect(fees).toContainEqual(
        expect.objectContaining({ amountUsd: 8, feeType: 'supplemental', label: 'additional vehicle fee' }),
      )
    })

    it.each([
      ['Fees are $35 per night. Extra vehicles are $10 per night each.', [35]],
      ['Campsites are $35 per night plus $10 per night for each additional vehicle.', [35]],
      ['Campsites are $35 per night, additional vehicles $10 per night.', [35]],
      ['Extra vehicle, $10 per night. Campsites: $35 per night.', [35]],
      ['Camping fee for a second vehicle is $10.', []],
      ['Campsites: $35 per night. $10 per night (additional vehicle).', [35]],
      ['$10 per night will be charged for additional vehicles.', []],
      ['2nd vehicle $10 per night', []],
      ['There is an additional vehicle fee of $10 per night', []],
      ['Extra vehicle charge of $10/night', []],
      ['Additional vehicle rate: $10 per night', []],
      ['Additional vehicles must pay $10 per night', []],
      ['Additional vehicles per site: $10 per night', []],
      ['Additional Vehicles (limit 1, if space permits): $10 per night', []],
      ['Additional vehicles; $8 per night', []],
      ['Extra vehicles: $8 - $10 per night', []],
      ['Site fee is $10 per night per extra vehicle.', []],
    ])('reads only the campsite rate from "%s"', (content, expected) => {
      expect(campingAmounts(content)).toEqual(expected)
    })

    it.each([
      ['Sites are $35 per night and include one vehicle.', [35]],
      ['An additional vehicle is allowed. Campsites are $35 per night.', [35]],
      ['Extra vehicles cost $10, campsites are $35 per night.', [35]],
      ['With an extra vehicle allowed, campsites are $35 per night.', [35]],
      ['Campsites are $35 per night. For each additional vehicle, see the kiosk.', [35]],
      ['RV sites (extra vehicle included) $35 per night.', [35]],
      ['Second vehicle free, $35 per night.', [35]],
      ['Campsite with extra vehicle parking - $35 per night', [35]],
      ['No additional vehicles allowed Campsites $35 per night', [35]],
      ['Extra vehicle parking available Tent sites $35 per night', [35]],
      ['Extra large car camping sites $35 per night', [35]],
      ['Camping fees include one additional vehicle: $35', [35]],
      ['Site fee including a second vehicle is $35.', [35]],
      ['Campsites are $35 per night (extra vehicle $10).', [35]],
      ['Campsites $35 per night Per additional vehicle $10', [35]],
      ['Tent sites $35 per night For each additional vehicle $10', [35]],
      ['Campsites $35 per night Extra vehicle fee; see kiosk', [35]],
      ['Campsites $35 per night Additional vehicles. Limit two.', [35]],
      ['Campsites: $35 per night, extra vehicle fee.', [35]],
      ['Sites hold one extra vehicle; $35 per night', [35]],
      ['Campsites with an additional vehicle are $35 per night', [35]],
      ['Includes up to one additional vehicle: $35 per night', [35]],
      ['Campsites are $35 per night (additional vehicle included).', [35]],
    ])('still reads the campsite rate from "%s"', (content, expected) => {
      expect(campingAmounts(content)).toEqual(expected)
    })

    it.each(['Second vehicle $10 per night.', 'Additional vehicle fee of $10 per night.'])(
      'lists the one charge in "%s" once',
      (content) => {
        expect(extractFeesFromContent(content)).toEqual([
          expect.objectContaining({ amountUsd: 10, feeType: 'supplemental' }),
        ])
      },
    )
  })

  it('ranks campgrounds by lowest verified camping fee', () => {
    const ranked = rankCampgroundsByCampingFee([
      {
        campgroundId: 'ice-house-reservoir',
        campgroundName: 'Ice House Campground',
        documentId: 'ice-house-reservoir-source-2-reservation',
        documentType: 'reservation',
        sourceName: 'U.S. Forest Service',
        sourceUrl: 'https://example.com/ice-house',
        fees: [
          { amountUsd: 36, label: 'single site fee', feeType: 'camping', excerpt: 'Single site fee is $36.' },
          { amountUsd: 72, label: 'double site fee', feeType: 'camping', excerpt: 'Double site fee is $72.' },
        ],
        lowestCampingFeeUsd: 36,
      },
      {
        campgroundId: 'sample-campground',
        campgroundName: 'Sample Campground',
        documentId: 'sample-reservation',
        documentType: 'reservation',
        sourceName: 'California State Parks',
        sourceUrl: 'https://example.com/sample',
        fees: [
          { amountUsd: 45, label: 'single site fee', feeType: 'camping', excerpt: 'Single site fee is $45.' },
        ],
        lowestCampingFeeUsd: 45,
      },
    ])

    expect(ranked).toHaveLength(2)
    expect(ranked[0].campgroundId).toBe('ice-house-reservoir')
    expect(ranked[0].lowestCampingFeeUsd).toBe(36)
    expect(ranked[1].campgroundId).toBe('sample-campground')
  })

  it.each([
    // Emerald Bay (rules) and Samuel P. Taylor (description), as their pages write them.
    ['Campsites are $35 a night. Firewood is $10 a bundle and ice is $5 - cash only.', [35]],
    ['Senior: $7.00 per vehicle (ages 62+) Standard Campsites: $35 Senior Campsite Rate: $33 The following', [35]],
    ['Additional vehicles are $10 a night.', []],
    ['Campsites are $35 a night, $10 a night for each extra vehicle.', [35]],
  ])('reads the campsite rate in "%s"', (content, expected) => {
    const camping = extractFeesFromContent(content).filter((fee) => fee.feeType === 'camping')
    expect(camping.map((fee) => fee.amountUsd)).toEqual(expected)
  })

  it('reads only real campsite rates from the knowledge documents', () => {
    // A new document that adds a line here can change the "cheapest" answer: check it's a campsite
    // rate, not a hike-and-bike, pet, boat or senior price.
    const rates = extractAllCampgroundPricing().flatMap((record) => record.fees
      .filter((fee) => fee.feeType === 'camping')
      .map((fee) => `${record.campgroundId} $${fee.amountUsd}`))
    expect([...new Set(rates)].sort()).toEqual([
      'emerald-bay-eagle-point $35',
      'ice-house-reservoir $36',
      'ice-house-reservoir $72',
      'mcarthur-burney-falls $35',
      'samuel-p-taylor $35',
    ])
  })

  it('requires at least two campgrounds with camping fees for cheapest comparison', () => {
    expect(hasSufficientPricingForCheapestComparison([])).toBe(false)
    expect(hasSufficientPricingForCheapestComparison([
      { campgroundId: 'a', campgroundName: 'A', lowestCampingFeeUsd: 36, feeLabel: 'single site fee', sourceName: 'X', sourceUrl: 'https://x', documentId: 'a' },
    ])).toBe(false)
    expect(hasSufficientPricingForCheapestComparison([
      { campgroundId: 'a', campgroundName: 'A', lowestCampingFeeUsd: 36, feeLabel: 'single site fee', sourceName: 'X', sourceUrl: 'https://x', documentId: 'a' },
      { campgroundId: 'b', campgroundName: 'B', lowestCampingFeeUsd: 45, feeLabel: 'single site fee', sourceName: 'Y', sourceUrl: 'https://y', documentId: 'b' },
    ])).toBe(true)
  })

  it('builds a verified pricing prompt section without invented amounts', () => {
    const section = buildVerifiedPricingPromptSection([
      {
        campgroundId: 'ice-house-reservoir',
        campgroundName: 'Ice House Campground',
        documentId: 'ice-house-reservoir-source-2-reservation',
        documentType: 'reservation',
        sourceName: 'U.S. Forest Service',
        sourceUrl: 'https://example.com/ice-house',
        fees: [
          { amountUsd: 36, label: 'single site fee', feeType: 'camping', excerpt: 'Single site fee is $36.' },
        ],
        lowestCampingFeeUsd: 36,
      },
    ], [
      {
        campgroundId: 'ice-house-reservoir',
        campgroundName: 'Ice House Campground',
        lowestCampingFeeUsd: 36,
        feeLabel: 'single site fee',
        sourceName: 'U.S. Forest Service',
        sourceUrl: 'https://example.com/ice-house',
        documentId: 'ice-house-reservoir-source-2-reservation',
      },
    ])

    expect(section).toContain('Verified pricing extracted from official sources')
    expect(section).toContain('$36.00')
    expect(section).toContain('Ice House Campground')
  })

  it('sorts reservation documents ahead of descriptions for price questions', () => {
    const sorted = sortResultsForPriceQuestion([
      {
        document: {
          id: 'desc-1',
          campgroundId: 'ice-house-reservoir',
          title: 'Ice House Description',
          documentType: 'description',
          content: 'Scenic mountain campground.',
          sourceUrl: 'https://example.com/desc',
          sourceName: 'U.S. Forest Service',
        },
        relevanceScore: 50,
        sourceUrl: 'https://example.com/desc',
        sourceName: 'U.S. Forest Service',
        campgroundName: 'Ice House Campground',
      },
      {
        document: {
          id: 'res-1',
          campgroundId: 'ice-house-reservoir',
          title: 'Ice House Reservation Information',
          documentType: 'reservation',
          content: 'Single site fee is $36.',
          sourceUrl: 'https://example.com/res',
          sourceName: 'U.S. Forest Service',
        },
        relevanceScore: 40,
        sourceUrl: 'https://example.com/res',
        sourceName: 'U.S. Forest Service',
        campgroundName: 'Ice House Campground',
      },
    ])

    expect(sorted[0].document.documentType).toBe('reservation')
    expect(extractCampgroundPricingFromResult(sorted[0]).fees[0].amountUsd).toBe(36)
  })
})
