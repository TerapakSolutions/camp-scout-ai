import { campgrounds } from '../data/campgrounds'
import { isReserveCalifornia, liveAvailabilitySource } from './liveAvailability'

describe('liveAvailabilitySource', () => {
  it('reads the Recreation.gov facility id from the reservation URL', () => {
    expect(
      liveAvailabilitySource({ id: 'x', reservationUrl: 'https://www.recreation.gov/camping/campgrounds/232447' }),
    ).toEqual({ platform: 'recgov', facilityId: '232447', platformName: 'Recreation.gov' })
  })

  it('has no source for a state park, a Flybook campground, an operator site, or nothing', () => {
    // Sly Park's booking system is not one we can read.
    expect(liveAvailabilitySource({ id: 'sly-park', reservationUrl: 'https://www.eid.org/' })).toBeNull()
    expect(liveAvailabilitySource({ id: 'van-damme-sp', reservationUrl: 'https://www.reservecalifornia.com/' })).toBeNull()
    expect(liveAvailabilitySource({ id: 'x', reservationUrl: null })).toBeNull()
    expect(liveAvailabilitySource(null)).toBeNull()
    expect(isReserveCalifornia('https://www.reservecalifornia.com/')).toBe(true)
    expect(isReserveCalifornia('https://www.recreation.gov/camping/campgrounds/1')).toBe(false)
  })

  // Found 2026-12-11: this entry carried 232449, which is North Pines (81 sites, no December
  // dates). Recreation.gov's Upper Pines is 232447 (237 sites, loop "Upper Pines").
  it('points the curated Upper Pines entry at Upper Pines', () => {
    const upperPines = campgrounds.find((c) => c.id === 'yosemite-upper-pines')
    expect(liveAvailabilitySource(upperPines)?.facilityId).toBe('232447')
  })

  // Found 2026-12-31: Jedediah Smith carried 232677, which is Poole Knobs in Tennessee, so its page
  // showed that campground's openings. Gold Bluffs carried 232495, which does not exist. Before you
  // add an id here, open its Recreation.gov page and check the campground's name.
  it('reads live openings only from Recreation.gov pages that were opened and checked', () => {
    const facilities = Object.fromEntries(
      campgrounds
        .map((c) => [c.id, liveAvailabilitySource(c)?.facilityId])
        .filter(([, facilityId]) => facilityId),
    )
    expect(facilities).toEqual({
      'lassen-manzanita-lake': '234039',
      'yosemite-upper-pines': '232447',
      'ice-house-reservoir': '232061',
    })
  })
})
