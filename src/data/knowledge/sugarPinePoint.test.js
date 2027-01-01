import { campgrounds } from '../campgrounds'
import { getAllKnowledgeDocuments } from './documents'

// page_id=504 is Tahoe State Recreation Area, a different park in Tahoe City. Its season, dog rules
// and site sizes were once stored, and shown, as Sugar Pine Point's.
const OFFICIAL_PAGE = 'https://www.parks.ca.gov/?page_id=510'

describe('Sugar Pine Point sources', () => {
  const documents = getAllKnowledgeDocuments().filter((d) => d.campgroundId === 'sugar-pine-point')

  it('links to its own park page', () => {
    expect(campgrounds.find((c) => c.id === 'sugar-pine-point').sourceUrl).toBe(OFFICIAL_PAGE)
  })

  it('leaves out notices that were only true on the day the page was read', () => {
    for (const { content } of documents) {
      expect(content).not.toMatch(/blizzard|currently (open|closed)|closed until|no upcoming|&[a-z#]+\w*;/i)
    }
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
