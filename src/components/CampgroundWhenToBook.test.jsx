import { render, screen } from '@testing-library/react'
import CampgroundWhenToBook from './CampgroundWhenToBook'
import { campgrounds } from '../data/campgrounds'

const SIX_MONTHS = 'Book up to six months ahead.'
const WALK_UP = 'First come, first served.'
const PARKS = 'https://www.parks.ca.gov/?page_id='
const STATEWIDE = 'https://www.parks.ca.gov/reservations'
const NPS = 'https://www.nps.gov'
const RECGOV = 'https://www.recreation.gov/camping/campgrounds'

// The owner approved this wording on 2026-12-31. Each page was read that day and says what the line says.
// Five state parks' pages give no window, so their line rests on the statewide reservations page.
const APPROVED = {
  'yosemite-upper-pines': ['Opens five months ahead, on the 15th of each month at 7 a.m. Pacific.', `${NPS}/yose/planyourvisit/camping.htm`],
  'portola-redwoods': ['Opens six months ahead at 8 a.m. Pacific.', `${PARKS}539`],
  'emerald-bay-eagle-point': [SIX_MONTHS, `${PARKS}506`],
  'van-damme-sp': [SIX_MONTHS, `${PARKS}433`],
  'humboldt-redwoods-burlington': [SIX_MONTHS, `${PARKS}425`],
  'plumas-eureka': [SIX_MONTHS, `${PARKS}507`],
  'sonoma-coast-bodega-dunes': ['Book from six months to 48 hours ahead. After that, first come, first served at the park.', `${PARKS}451`],
  // The drawing page names this park. The owner approved this line on 2027-01-01.
  'mcarthur-burney-falls': [
    `${SIX_MONTHS} Some sites are offered earlier in a free drawing; apply up to eight months ahead. Usually first come, first served from Labor Day to mid-May.`,
    `${PARKS}455`,
    `${PARKS}31271`,
  ],
  'sugar-pine-point': [`${SIX_MONTHS} First come, first served in winter, starting October 1.`, `${PARKS}510`],
  // The park service gives the season; the state's page for the same park gives the window.
  'redwood-gold-bluffs-beach': [`${SIX_MONTHS} First come, first served from early October to mid-May.`, `${PARKS}415`, `${NPS}/redw/planyourvisit/gold-bluffs-beach-campground.htm`],
  // The state says November to April and the park service says early October to mid-May. These months are in both.
  'redwood-jedediah-smith': [`${SIX_MONTHS} First come, first served from November through April.`, STATEWIDE, `${PARKS}413`],
  'castle-crags': [WALK_UP, `${PARKS}454`],
  'mount-tamalpais-pantoll': [WALK_UP, `${PARKS}471`],
  'silver-lake-west': [WALK_UP, 'https://www.eid.org/recreation/silver-lake'],
  'donner-memorial': [SIX_MONTHS, `${PARKS}30552`],
  'samuel-p-taylor': [SIX_MONTHS, STATEWIDE],
  'bothe-napa-valley': [SIX_MONTHS, STATEWIDE],
  'clear-lake-sp': [SIX_MONTHS, STATEWIDE],
  'lake-oroville-loafer-creek': [SIX_MONTHS, STATEWIDE],
  'standish-hickey': [SIX_MONTHS, STATEWIDE],
  'lassen-manzanita-lake': [SIX_MONTHS, `${RECGOV}/234039?tab=seasons`],
  'ice-house-reservoir': [SIX_MONTHS, `${RECGOV}/232061?tab=seasons`],
  // Official pages disagree on the winter dates. No line until the operator confirms them.
  'sly-park': ['none'],
}

describe('CampgroundWhenToBook', () => {
  it('lists every campground Camp Scout has', () => {
    expect(Object.keys(APPROVED).sort()).toEqual(campgrounds.map((c) => c.id).sort())
  })

  it.each(Object.entries(APPROVED))('%s shows the approved line and its sources', (id, [text, ...urls]) => {
    const { container } = render(<CampgroundWhenToBook campground={campgrounds.find((c) => c.id === id)} />)
    if (text === 'none') {
      expect(container).toBeEmptyDOMElement()
      return
    }
    expect(container.querySelector('p').textContent).toBe(`When to book: ${text}`)
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(urls)
    expect(container).toHaveTextContent('checked Dec 31, 2026')
  })

  it('names each source and opens it in a new tab', () => {
    const sources = [{ name: 'Page A', url: 'https://a.example/' }, { name: 'Page B', url: 'https://b.example/' }]
    const { container } = render(
      <CampgroundWhenToBook campground={{ whenToBook: { season: 'First come, first served', sources, checkedOn: '2026-12-31' } }} />,
    )
    expect(container).toHaveTextContent('Sources: Page A, Page B, checked Dec 31, 2026')
    for (const link of screen.getAllByRole('link')) {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    }
  })
})
