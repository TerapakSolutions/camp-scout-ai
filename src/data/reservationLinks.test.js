import { campgrounds } from './campgrounds'
import { isReserveCalifornia } from '../utils/liveAvailability'

const RC = 'https://www.reservecalifornia.com'

// Each link was opened in a browser on 2026-12-31 and showed the park or campground named here.
// A campground link is used only when the entry names one campground that the site lists as one.
const LINKS = {
  'emerald-bay-eagle-point': `${RC}/park/641`, // Emerald Bay SP (Eagle Point is split into two listings)
  'van-damme-sp': `${RC}/park/731`, // Van Damme SP
  'humboldt-redwoods-burlington': `${RC}/park/657/509`, // Humboldt Redwoods SP, Burlington Camp
  'mcarthur-burney-falls': `${RC}/park/674`, // McArthur-Burney Falls Memorial SP
  'samuel-p-taylor': `${RC}/park/705`, // Samuel P. Taylor SP
  'bothe-napa-valley': `${RC}/park/620`, // Bothe-Napa Valley SP
  'sonoma-coast-bodega-dunes': `${RC}/park/718/2061`, // Sonoma Coast SP, Bodega Dunes
  'castle-crags': `${RC}/park/624`, // Castle Crags SP
  'clear-lake-sp': `${RC}/park/628`, // Clear Lake SP
  'lake-oroville-loafer-creek': `${RC}/park/662`, // Lake Oroville SRA (Loafer Creek is split into several listings)
  'plumas-eureka': `${RC}/park/692`, // Plumas-Eureka SP
  'donner-memorial': `${RC}/park/640`, // Donner Memorial SP
  'sugar-pine-point': `${RC}/park/724`, // Sugar Pine Point SP
  'portola-redwoods': `${RC}/park/695`, // Portola Redwoods SP
  'standish-hickey': `${RC}/park/721`, // Standish-Hickey SRA
  'redwood-jedediah-smith': `${RC}/park/660`, // Jedediah Smith Redwoods SP
  // Prairie Creek's page on parks.ca.gov links to park 696, but that is only Elk Prairie Campground.
  'redwood-gold-bluffs-beach': `${RC}/park/697`, // Prairie Creek Redwoods SP Gold Bluffs Beach Camp
  // Pantoll is first come, first served. ReserveCalifornia lists other Mount Tamalpais sites, not Pantoll.
  'mount-tamalpais-pantoll': `${RC}/`,
}

describe('reservation links', () => {
  it('sends each state park to its own ReserveCalifornia page', () => {
    const actual = Object.fromEntries(
      campgrounds.filter((c) => isReserveCalifornia(c.reservationUrl)).map((c) => [c.id, c.reservationUrl]),
    )
    expect(actual).toEqual(LINKS)
  })

  it("sends Sly Park to EID's online booking calendar", () => {
    expect(campgrounds.find((c) => c.id === 'sly-park').reservationUrl).toBe(
      'https://caeldoradoidweb.myvscloud.com/webtrac/web/siterentals.html?location=SLYPARKRECREATIONAREA',
    )
  })
})
