/** @jest-environment node */
import { generateGroundedAnswer } from './groundedAnswerGenerator.js'
import { CAMPGROUND_ELEVATIONS } from '../../data/knowledge/campgroundElevation.js'

/**
 * Owner's screenshot, 2026-12-16 08:19 PT: the elevation answer cites El Dorado Irrigation District,
 * Recreation.gov and the U.S. Forest Service, but the Sources list showed only California State
 * Parks (the 3 retrieved Donner pages). The elevation table's sources now join the list, each with
 * the campground it is for.
 */
const stubProvider = { name: 'fake', generateAnswer: async () => ({ text: 'stub', model: 'stub' }) }
const ask = (question) => generateGroundedAnswer({ question, campgroundId: '', answerProvider: stubProvider })

describe('the Sources list on an elevation question', () => {
  it('lists every elevation source once, with the campground it is for', async () => {
    const result = await ask('need the highest elevation campground you have.')
    const byUrl = new Map(result.sources.map((s) => [s.sourceUrl, s]))

    for (const entry of CAMPGROUND_ELEVATIONS) {
      expect(byUrl.has(entry.sourceUrl)).toBe(true)
    }
    expect(byUrl.get('https://www.eid.org/recreation/silver-lake')).toMatchObject({
      sourceName: 'El Dorado Irrigation District',
      detail: 'Elevation: Silver Lake West Campground',
    })
    expect(byUrl.get('https://www.recreation.gov/camping/campgrounds/234039').detail).toBe(
      'Elevation: Manzanita Lake Campground (Lassen Volcanic NP)',
    )
    // Donner's elevation page is the retrieved overview page: listed once.
    expect(result.sources.filter((s) => s.sourceUrl === 'https://www.parks.ca.gov/?page_id=503')).toHaveLength(1)
  })

  it('keeps the retrieved pages first, then the elevation sources', async () => {
    const result = await ask('need the highest elevation campground you have.')
    expect(result.sources[0].sourceName).toBe('California State Parks')
    expect(result.sources[0].detail).toBeUndefined()
  })

  it('leaves the Sources list alone for other questions', async () => {
    const result = await ask('Are dogs allowed at Donner?')
    expect(result.sources.some((s) => s.sourceUrl.includes('eid.org') || s.detail)).toBe(false)
  })
})
