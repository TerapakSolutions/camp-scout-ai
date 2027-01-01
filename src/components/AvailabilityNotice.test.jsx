import { render, screen } from '@testing-library/react'
import AvailabilityNotice from './AvailabilityNotice'

const recGov = { id: 'yosemite-upper-pines', reservationUrl: 'https://www.recreation.gov/camping/campgrounds/232447' }
const statePark = { id: 'van-damme-sp', reservationUrl: 'https://www.reservecalifornia.com/' }
const flybook = { id: 'sly-park', reservationUrl: 'https://www.eid.org/recreation' }
const operator = { id: 'somewhere-else', reservationUrl: 'https://example.org/book' }

describe('AvailabilityNotice', () => {
  it('never shows the old blanket "Availability not connected" label', () => {
    for (const campground of [undefined, recGov, statePark, flybook, operator]) {
      for (const compact of [true, false]) {
        const { unmount } = render(<AvailabilityNotice campground={campground} compact={compact} />)
        expect(screen.queryByText(/Availability not connected/i)).not.toBeInTheDocument()
        unmount()
      }
    }
  })

  describe('on a card (compact)', () => {
    it('says "Live availability" for a Recreation.gov campground', () => {
      render(<AvailabilityNotice campground={recGov} compact />)
      expect(screen.getByText('Live availability')).toBeInTheDocument()
    })

    it.each([
      ['a California state park', statePark],
      ['a Flybook campground', flybook],
      ['an operator site', operator],
    ])('says "Check official site" for %s', (_name, campground) => {
      render(<AvailabilityNotice campground={campground} compact />)
      expect(screen.getByText('Check official site')).toBeInTheDocument()
      expect(screen.queryByText('Live availability')).not.toBeInTheDocument()
    })
  })

  describe('on a campground page', () => {
    it('renders nothing where the page shows live availability itself', () => {
      const { container } = render(<AvailabilityNotice campground={recGov} />)
      expect(container).toBeEmptyDOMElement()
    })

    it('names ReserveCalifornia for a state park', () => {
      render(<AvailabilityNotice campground={statePark} />)
      expect(screen.getByRole('status')).toHaveTextContent('Live availability is not available here yet')
      expect(screen.getByRole('status')).toHaveTextContent('ReserveCalifornia')
    })

    it('does not name ReserveCalifornia for another site', () => {
      render(<AvailabilityNotice campground={operator} />)
      expect(screen.getByRole('status')).not.toHaveTextContent('ReserveCalifornia')
    })
  })

  it('on the list page, says what is and is not connected', () => {
    render(<AvailabilityNotice />)
    expect(screen.getByRole('status')).toHaveTextContent('Live availability for Recreation.gov campgrounds')
    expect(screen.getByRole('status')).toHaveTextContent('California state parks are not connected yet')
  })

  it('does not send people to check openings when sites are only first come, first served', () => {
    const walkUp = { season: 'First come, first served', sources: [], checkedOn: '2026-12-31' }
    const park = { id: 'x', reservationUrl: 'https://www.reservecalifornia.com/' }

    const { container, rerender } = render(<AvailabilityNotice campground={{ ...park, whenToBook: walkUp }} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<AvailabilityNotice campground={{ ...park, whenToBook: { ...walkUp, window: 'Book up to six months ahead' } }} />)
    expect(screen.getByText(/use the reservation link below/i)).toBeInTheDocument()
  })
})
