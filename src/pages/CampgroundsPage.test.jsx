import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import CampgroundsPage from './CampgroundsPage'
import { AuthProvider } from '../contexts/AuthContext'
import { getAllRegions, getAllTags } from '../data/campgroundData'
import { fetchRecgovCampgrounds } from '../api/campgroundMediaClient'

jest.mock('../api/campgroundMediaClient', () => ({
  ...jest.requireActual('../api/campgroundMediaClient'),
  fetchRecgovCampgrounds: jest.fn(() => Promise.resolve([])),
}))

function renderCampgroundsPage(initialEntry = '/campgrounds') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/campgrounds" element={<CampgroundsPage />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('CampgroundsPage', () => {
  it('renders real seed campgrounds', () => {
    renderCampgroundsPage()

    expect(screen.getByText('Browse Campgrounds')).toBeInTheDocument()
    expect(screen.queryByText(/Availability not connected/i)).not.toBeInTheDocument()
    expect(screen.getAllByText('Live availability').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Check official site').length).toBeGreaterThan(0)
    expect(screen.getByText(/Showing \d+ campground/)).toBeInTheDocument()
  })

  it('filters campgrounds by search query', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const search = screen.getByRole('searchbox')
    await user.type(search, 'Yosemite')

    expect(screen.getByText(/Upper Pines Campground/)).toBeInTheDocument()
  })

  it('filters campgrounds by multiple amenities', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const amenitiesFieldset = screen.getByLabelText('Filter by amenities')
    const checkboxes = within(amenitiesFieldset).getAllByRole('checkbox')
    expect(checkboxes.length).toBeGreaterThan(1)

    await user.click(checkboxes[0])
    await user.click(checkboxes[1])

    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).toBeChecked()
    expect(screen.getByText(/Clear amenities \(2\)/)).toBeInTheDocument()
  })

  it('filters campgrounds by multiple regions', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const [firstRegion, secondRegion] = getAllRegions().slice(0, 2)
    const regionFieldset = screen.getByLabelText('Filter by region')

    await user.click(within(regionFieldset).getByRole('checkbox', { name: firstRegion }))
    await user.click(within(regionFieldset).getByRole('checkbox', { name: secondRegion }))

    expect(screen.getByLabelText('Selected regions')).toHaveTextContent(firstRegion)
    expect(screen.getByLabelText('Selected regions')).toHaveTextContent(secondRegion)
    expect(screen.getByText(/Clear regions \(2\)/)).toBeInTheDocument()
  })

  it('removes an individual region chip', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const [firstRegion, secondRegion] = getAllRegions().slice(0, 2)
    const regionFieldset = screen.getByLabelText('Filter by region')

    await user.click(within(regionFieldset).getByRole('checkbox', { name: firstRegion }))
    await user.click(within(regionFieldset).getByRole('checkbox', { name: secondRegion }))
    await user.click(screen.getByRole('button', { name: `Remove ${firstRegion}` }))

    expect(screen.queryByRole('button', { name: `Remove ${firstRegion}` })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: `Remove ${secondRegion}` })).toBeInTheDocument()
    expect(screen.getByText(/Clear regions \(1\)/)).toBeInTheDocument()
  })

  it('filters campgrounds by multiple tags', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const [firstTag, secondTag] = getAllTags().slice(0, 2)
    const tagFieldset = screen.getByLabelText('Filter by tag')

    await user.click(within(tagFieldset).getByRole('checkbox', { name: firstTag }))
    await user.click(within(tagFieldset).getByRole('checkbox', { name: secondTag }))

    expect(screen.getByLabelText('Selected tags')).toHaveTextContent(firstTag)
    expect(screen.getByLabelText('Selected tags')).toHaveTextContent(secondTag)
    expect(screen.getByText(/Clear tags \(2\)/)).toBeInTheDocument()
  })

  it('removes an individual tag chip', async () => {
    const user = userEvent.setup()
    renderCampgroundsPage()

    const [firstTag, secondTag] = getAllTags().slice(0, 2)
    const tagFieldset = screen.getByLabelText('Filter by tag')

    await user.click(within(tagFieldset).getByRole('checkbox', { name: firstTag }))
    await user.click(within(tagFieldset).getByRole('checkbox', { name: secondTag }))
    await user.click(screen.getByRole('button', { name: `Remove ${firstTag}` }))

    expect(screen.queryByRole('button', { name: `Remove ${firstTag}` })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: `Remove ${secondTag}` })).toBeInTheDocument()
    expect(screen.getByText(/Clear tags \(1\)/)).toBeInTheDocument()
  })

  it('restores selected filters from repeated URL params', () => {
    const [firstRegion, secondRegion] = getAllRegions().slice(0, 2)
    const [firstTag, secondTag] = getAllTags().slice(0, 2)
    const params = new URLSearchParams()
    params.append('region', firstRegion)
    params.append('region', secondRegion)
    params.append('amenity', 'Showers')
    params.append('amenity', 'Restrooms')
    params.append('tag', firstTag)
    params.append('tag', secondTag)

    renderCampgroundsPage(`/campgrounds?${params.toString()}`)

    expect(
      within(screen.getByLabelText('Filter by region')).getByRole('checkbox', { name: firstRegion })
    ).toBeChecked()
    expect(
      within(screen.getByLabelText('Filter by region')).getByRole('checkbox', { name: secondRegion })
    ).toBeChecked()
    expect(
      within(screen.getByLabelText('Filter by amenities')).getByRole('checkbox', { name: 'Showers' })
    ).toBeChecked()
    expect(
      within(screen.getByLabelText('Filter by amenities')).getByRole('checkbox', {
        name: 'Restrooms',
      })
    ).toBeChecked()
    expect(
      within(screen.getByLabelText('Filter by tag')).getByRole('checkbox', { name: firstTag })
    ).toBeChecked()
    expect(
      within(screen.getByLabelText('Filter by tag')).getByRole('checkbox', { name: secondTag })
    ).toBeChecked()
  })
})

/** Epic CG-1.1: the page promises only what the visitor can do. */
describe('CampgroundsPage promises', () => {
  async function renderAs(user) {
    window.__CAMP_SCOUT_RUNTIME__ = user ? { apiToken: 'tok', user } : {}
    render(
      <MemoryRouter initialEntries={['/campgrounds']}>
        <AuthProvider>
          <CampgroundsPage />
        </AuthProvider>
      </MemoryRouter>
    )
    if (user) await waitFor(() => expect(screen.queryByText(/loading more/)).not.toBeInTheDocument())
  }

  afterEach(() => {
    delete window.__CAMP_SCOUT_RUNTIME__
    fetchRecgovCampgrounds.mockClear()
  })

  const signedIn = { email: 'camper@example.com' }

  // One row as /api/campgrounds/recgov returns it (fetchStateCampgrounds), not in the curated list.
  const importedRow = {
    id: '1000',
    facilityId: '1000',
    name: 'Ackerman Campground',
    region: 'Northern California',
    latitude: 39,
    longitude: -120,
    reservationUrl: 'https://www.recreation.gov/camping/campgrounds/1000',
    description: '',
  }

  it.each([
    ['signed out', null],
    ['signed in', signedIn],
  ])('%s: the watch banner names what can be watched, not "any campground"', async (_state, user) => {
    await renderAs(user)

    const banner = screen.getByText(/Fully booked\?/)
    expect(banner).toHaveTextContent('It works for Recreation.gov campgrounds.')
    expect(banner).not.toHaveTextContent(/Sly Park/)
    expect(banner).not.toHaveTextContent(/any campground/i)
  })

  it('signed out: does not claim the Recreation.gov list, and says sign-in adds it', async () => {
    await renderAs(null)

    expect(fetchRecgovCampgrounds).not.toHaveBeenCalled()
    expect(screen.queryByText(/plus every California Recreation\.gov campground/)).not.toBeInTheDocument()
    expect(screen.getByText(/Sign in to add California.s Recreation\.gov campgrounds/)).toBeInTheDocument()
  })

  it('signed out: says open nights and watches need sign-in', async () => {
    await renderAs(null)

    expect(screen.getByRole('status')).toHaveTextContent('sign in to see open nights')
    expect(screen.getByText(/Fully booked\?/)).toHaveTextContent('Sign in to set one up')
  })

  it('signed in: lists imported campgrounds, keeps the full-list line, and asks for no sign-in', async () => {
    fetchRecgovCampgrounds.mockResolvedValueOnce([importedRow])
    await renderAs(signedIn)

    expect(screen.getByText('Ackerman Campground')).toBeInTheDocument()
    expect(screen.getByText(/plus every California Recreation\.gov campground/)).toBeInTheDocument()
    expect(screen.queryByText(/sign in/i)).not.toBeInTheDocument()
  })
})
