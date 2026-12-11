/** @jest-environment node */
import { normalizeRecGov } from './recGovAdapter.js'
import { summarizeAvailability } from './availabilitySummary.js'

// Shape captured from Recreation.gov on 2026-12-11 (Upper Pines, facility 232447, site 044),
// trimmed to a few nights. The second and third sites are edited copies.
const raw = {
  campsites: {
    '100': {
      campsite_id: '100',
      site: '044',
      loop: 'Upper Pines',
      campsite_reserve_type: 'Site-Specific',
      availabilities: {
        '2026-12-10T00:00:00Z': 'Available',
        '2026-12-11T00:00:00Z': 'Reserved',
        '2026-12-14T00:00:00Z': 'Available',
        '2026-12-15T00:00:00Z': 'Available',
        '2026-12-16T00:00:00Z': 'Not Reservable',
      },
      quantities: { '2026-12-01T00:00:00Z': 0 },
      campsite_type: 'STANDARD NONELECTRIC',
      type_of_use: 'Overnight',
      min_num_people: 0,
      max_num_people: 6,
    },
    '101': {
      campsite_id: '101',
      site: '045',
      loop: 'Upper Pines',
      availabilities: { '2026-12-14T00:00:00Z': 'Available', '2026-12-15T00:00:00Z': 'Reserved' },
      campsite_type: 'RV NONELECTRIC',
      max_num_people: 6,
    },
    '102': {
      campsite_id: '102',
      site: '046',
      loop: 'Upper Pines',
      availabilities: { '2026-12-14T00:00:00Z': 'Reserved', '2026-12-15T00:00:00Z': 'Closed' },
    },
  },
}

const summarize = (today: string, maxSites?: number) =>
  summarizeAvailability(normalizeRecGov(raw), {
    today,
    maxSites,
    bookUrlFor: (siteId) => `https://book.test/${siteId}`,
  })

describe('summarizeAvailability', () => {
  it('counts open sites per night, in date order', () => {
    expect(summarize('2026-12-01').nights).toEqual([
      { date: '2026-12-10', openSites: 1 },
      { date: '2026-12-14', openSites: 2 },
      { date: '2026-12-15', openSites: 1 },
    ])
  })

  it('leaves out nights before today', () => {
    const summary = summarize('2026-12-11')
    expect(summary.nights.map((n) => n.date)).toEqual(['2026-12-14', '2026-12-15'])
    expect(summary.sites.find((s) => s.siteId === '100')?.openDates).toEqual(['2026-12-14', '2026-12-15'])
  })

  it('keeps tonight', () => {
    expect(summarize('2026-12-10').nights[0]).toEqual({ date: '2026-12-10', openSites: 1 })
  })

  it('lists only sites with an open night, most nights first, with a booking link', () => {
    const summary = summarize('2026-12-11')
    expect(summary.totalSites).toBe(3)
    expect(summary.openSiteCount).toBe(2)
    expect(summary.sites).toEqual([
      {
        siteId: '100',
        siteName: '044',
        loop: 'Upper Pines',
        siteType: 'STANDARD NONELECTRIC',
        maxPeople: 6,
        openDates: ['2026-12-14', '2026-12-15'],
        bookUrl: 'https://book.test/100',
      },
      {
        siteId: '101',
        siteName: '045',
        loop: 'Upper Pines',
        siteType: 'RV NONELECTRIC',
        maxPeople: 6,
        openDates: ['2026-12-14'],
        bookUrl: 'https://book.test/101',
      },
    ])
    expect(summary.truncated).toBe(false)
  })

  it('caps the site list and says so, without changing the counts', () => {
    const summary = summarize('2026-12-11', 1)
    expect(summary.sites).toHaveLength(1)
    expect(summary.openSiteCount).toBe(2)
    expect(summary.truncated).toBe(true)
    expect(summary.nights).toHaveLength(2)
  })

  it('reports nothing open for a campground whose sites carry no dates', () => {
    // North Pines in December 2026: 81 sites, every `availabilities` map empty.
    const closed = normalizeRecGov({ campsites: { '579': { campsite_id: '579', site: '101', availabilities: {} } } })
    const summary = summarizeAvailability(closed, { today: '2026-12-11', bookUrlFor: () => 'x' })
    expect(summary).toMatchObject({ totalSites: 1, openSiteCount: 0, nights: [], sites: [], hasDates: false })
  })

  it('tells "no dates published" apart from "fully booked"', () => {
    expect(summarize('2026-12-20')).toMatchObject({ openSiteCount: 0, hasDates: false })
    const booked = normalizeRecGov({
      campsites: { '1': { campsite_id: '1', site: 'A', availabilities: { '2026-12-25T00:00:00Z': 'Reserved' } } },
    })
    expect(summarizeAvailability(booked, { today: '2026-12-11', bookUrlFor: () => 'x' })).toMatchObject({
      openSiteCount: 0,
      hasDates: true,
    })
  })
})
