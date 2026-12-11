import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import CampgroundCard from './CampgroundCard'
import { campgrounds } from '../data/campgrounds'

describe('CampgroundCard', () => {
  const campground = campgrounds[0]

  it('renders campground info and availability notice', () => {
    render(
      <MemoryRouter>
        <CampgroundCard campground={campground} />
      </MemoryRouter>
    )

    expect(screen.getByText(campground.name)).toBeInTheDocument()
    expect(screen.getByText(campground.region)).toBeInTheDocument()
    // campgrounds[0] is a California state park, which we cannot read.
    expect(screen.getByText('Check official site')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /official source/i })).toHaveAttribute(
      'href',
      campground.sourceUrl
    )
  })

  it('marks a Recreation.gov campground as having live availability', () => {
    const upperPines = campgrounds.find((c) => c.id === 'yosemite-upper-pines')
    render(
      <MemoryRouter>
        <CampgroundCard campground={upperPines} />
      </MemoryRouter>
    )

    expect(screen.getByText('Live availability')).toBeInTheDocument()
    expect(screen.queryByText(/not connected/i)).not.toBeInTheDocument()
  })
})
