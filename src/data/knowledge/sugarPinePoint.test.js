import { campgrounds } from '../campgrounds'
import { extractFeesFromContent } from './campgroundPricing'
import { getAllKnowledgeDocuments } from './documents'

// page_id=504 is Tahoe State Recreation Area, a different park in Tahoe City. Its season, dog rules
// and site sizes were once stored, and shown, as Sugar Pine Point's.
const OFFICIAL_PAGE = 'https://www.parks.ca.gov/?page_id=510'

describe('Sugar Pine Point sources', () => {
  const documents = getAllKnowledgeDocuments().filter((d) => d.campgroundId === 'sugar-pine-point')

  it('links to its own park page', () => {
    expect(campgrounds.find((c) => c.id === 'sugar-pine-point').sourceUrl).toBe(OFFICIAL_PAGE)
  })

  // These texts are the official page with parts removed by hand. Ingesting the page again brings the
  // removed parts back, so the next three checks say what to take out.
  it('leaves out notices that were only true on the day the page was read', () => {
    for (const { content } of documents) {
      expect(content).not.toMatch(
        /blizzard|currently|closed until|just waking|no upcoming|news releases|job opportunities|20\d\d season|sept 7/i,
      )
      expect(content).not.toMatch(/&#?\w+;/)
    }
  })

  it('states no nightly price: the page gives only a winter rate and an extra-vehicle fee', () => {
    expect(documents.flatMap((d) => extractFeesFromContent(d.content)).filter((f) => f.feeType === 'camping')).toEqual([])
  })

  it('fits in the AI summary, so the reservation and dog rules are not cut off', () => {
    // The model reads about 8,000 characters, including each document's heading.
    expect(documents.map((d) => d.content).join('').length).toBeLessThan(7000)
    const text = documents.map((d) => d.content).join(' ')
    expect(text).toMatch(/first come \/ first serve basis starting Oct 1st/)
    expect(text).toMatch(/Fees include one vehicle\./)
    expect(text).toMatch(/Dogs not allowed on beaches or dirt trails/)
    expect(text).toMatch(/Reservations can be made 6 months in advance/)
  })

  it('takes every document from that page, and none describes Tahoe SRA', () => {
    expect(documents.length).toBeGreaterThan(0)
    for (const document of documents) {
      expect(document.sourceUrl).toBe(OFFICIAL_PAGE)
      expect(document.content).not.toMatch(/Tahoe State Recreation Area|Tahoe SRA|TSRA|Gatekeepers/)
    }
    expect(documents.map((d) => d.content).join(' ')).toMatch(/Sugar Pine Point State Park/)
  })
})
