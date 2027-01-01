import { render, screen } from '@testing-library/react'
import CampgroundMapLink from './CampgroundMapLink'

const map = { mapUrl: 'https://www.parks.ca.gov/map.pdf', mapSourceName: 'California State Parks' }

describe('CampgroundMapLink', () => {
  it('links to the official map in a new tab and names who publishes it', () => {
    render(<CampgroundMapLink campground={map} />)
    const link = screen.getByRole('link', { name: 'Campground map (California State Parks)' })
    expect(link).toHaveAttribute('href', map.mapUrl)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('calls a whole-park map a park map, so nobody expects campsites on it', () => {
    render(<CampgroundMapLink campground={{ ...map, mapKind: 'park' }} />)
    expect(screen.getByRole('link', { name: 'Park map (California State Parks)' })).toBeInTheDocument()
    expect(screen.queryByText(/campground map/i)).not.toBeInTheDocument()
  })

  it('shows nothing when there is no map', () => {
    const { container } = render(<CampgroundMapLink campground={{}} />)
    expect(container).toBeEmptyDOMElement()
  })
})
