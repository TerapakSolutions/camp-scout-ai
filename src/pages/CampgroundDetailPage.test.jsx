import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import CampgroundDetailPage from './CampgroundDetailPage'
import { campgrounds } from '../data/campgrounds'
import { getPrimaryImage } from '../data/campgroundData'
import { AuthProvider } from '../contexts/AuthContext'

jest.mock('../api/summaryClient.js', () => ({
  postSummary: jest.fn(),
  SummaryApiError: class SummaryApiError extends Error {
    constructor(message, statusCode) {
      super(message)
      this.statusCode = statusCode
    }
  },
}))

import { postSummary } from '../api/summaryClient.js'

jest.mock('../api/availabilityClient.js', () => ({
  fetchAvailability: jest.fn(),
}))

import { fetchAvailability } from '../api/availabilityClient.js'

const summarySuccessPayload = {
  status: 'success',
  sections: {
    overview: 'Scenic campground overview.',
    amenities: 'Restrooms available.',
    restrictions: 'Follow posted rules.',
    reservations: 'Reserve online.',
    highlights: 'Near popular trails.',
  },
  citations: [
    {
      id: 'doc-1',
      title: 'Campground Description',
      sourceName: 'National Park Service',
      sourceUrl: 'https://example.com',
      documentType: 'description',
    },
  ],
  sources: [
    {
      sourceName: 'National Park Service',
      sourceUrl: 'https://example.com',
      authorityRank: 1,
    },
  ],
  confidence: 'high',
  model: 'fake-model',
  generatedAt: '2026-06-27T15:30:00.000Z',
  knowledgeSnapshot: {
    id: 'abc123',
    contentHash: 'abc123',
    lastFetchedAt: '2026-06-25T17:52:19.161Z',
    sourceName: 'National Park Service',
  },
}

describe('CampgroundDetailPage', () => {
  const sparseCampground = campgrounds.find((campground) => campground.id === 'emerald-bay-eagle-point')
  const yosemite = campgrounds.find((campground) => campground.id === 'yosemite-upper-pines')
  const silverLake = campgrounds.find((campground) => campground.id === 'silver-lake-west')
  const iceHouse = campgrounds.find((campground) => campground.id === 'ice-house-reservoir')

  afterEach(() => {
    delete window.__CAMP_SCOUT_RUNTIME__
  })

  beforeEach(() => {
    // These cases cover the signed-in page (AI summary etc.). Signed-out behavior
    // is covered in src/AppRoutes.test.jsx.
    window.__CAMP_SCOUT_RUNTIME__ = {
      apiToken: 'test-token',
      user: { email: 'camper@example.com' },
    }
    fetchAvailability.mockReset()
    fetchAvailability.mockImplementation((platform, facilityId, month) =>
      Promise.resolve({
        platform,
        facilityId,
        month,
        fetchedAt: '2026-12-11T17:00:00.000Z',
        campgroundUrl: `https://www.recreation.gov/camping/campgrounds/${facilityId}/availability`,
        totalSites: 237,
        openSiteCount: 1,
        hasDates: true,
        truncated: false,
        nights: [{ date: `${month}-14`, openSites: 1 }],
        sites: [
          {
            siteId: '100',
            siteName: '044',
            loop: 'Upper Pines',
            openDates: [`${month}-14`],
            bookUrl: 'https://www.recreation.gov/camping/campsites/100',
          },
        ],
      }),
    )
    postSummary.mockImplementation(({ campgroundId }) =>
      Promise.resolve({
        ...summarySuccessPayload,
        campgroundId,
        campgroundName: campgrounds.find((campground) => campground.id === campgroundId)?.name ?? '',
      }),
    )
  })

  function renderDetail(id) {
    return render(
      <AuthProvider>
        <MemoryRouter initialEntries={[`/campgrounds/${id}`]}>
          <Routes>
            <Route path="/campgrounds/:id" element={<CampgroundDetailPage />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    )
  }

  it('shows sparse campground details with image placeholder and generated timestamp', async () => {
    renderDetail(sparseCampground.id)

    expect(screen.getByText(sparseCampground.name)).toBeInTheDocument()
    // A California state park: we cannot read ReserveCalifornia, and the page says so.
    expect(screen.getByText('Live availability is not available here yet')).toBeInTheDocument()
    expect(fetchAvailability).not.toHaveBeenCalled()
    // No curated image + a known operator (state park) → branded placeholder banner.
    // Skips links: the "When to book" source has the same name.
    expect(screen.getByText('California State Parks', { ignore: 'a' })).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByText('AI summary')).toBeInTheDocument()
    })

    expect(screen.getByText(/Generated on/i)).toBeInTheDocument()
    expect(postSummary).toHaveBeenCalledWith({ campgroundId: sparseCampground.id })
  })

  it('shows Yosemite with official image and AI summary metadata', async () => {
    renderDetail(yosemite.id)

    await waitFor(() => {
      expect(screen.getByText('AI summary')).toBeInTheDocument()
    })

    const primaryImage = getPrimaryImage(yosemite)
    expect(
      screen.getByRole('img', { name: primaryImage.altText }),
    ).toHaveAttribute('src', primaryImage.url)
    expect(screen.getByText(/Knowledge snapshot from National Park Service/i)).toBeInTheDocument()
  })

  it('shows Silver Lake West with USFS-backed primary image', async () => {
    renderDetail(silverLake.id)

    await waitFor(() => {
      expect(screen.getByText('AI summary')).toBeInTheDocument()
    })

    const primaryImage = getPrimaryImage(silverLake)
    expect(screen.getByRole('img', { name: primaryImage.altText })).toBeInTheDocument()
    expect(screen.getByText('U.S. Forest Service')).toBeInTheDocument()
  })

  it('shows Ice House with official image linked to source page', async () => {
    renderDetail(iceHouse.id)

    await waitFor(() => {
      expect(screen.getByText('AI summary')).toBeInTheDocument()
    })

    const primaryImage = getPrimaryImage(iceHouse)
    expect(screen.getAllByRole('link', { name: /official source/i })[0]).toHaveAttribute(
      'href',
      primaryImage.sourceUrl,
    )
  })

  it('shows live availability for Upper Pines, read from its own Recreation.gov facility', async () => {
    renderDetail('yosemite-upper-pines')

    expect(await screen.findByRole('link', { name: /Book site 044/ })).toHaveAttribute(
      'href',
      'https://www.recreation.gov/camping/campsites/100',
    )
    // 232447 is Upper Pines. 232449, which this entry used to carry, is North Pines.
    expect(fetchAvailability).toHaveBeenCalledWith('recgov', '232447', expect.stringMatching(/^\d{4}-\d{2}$/), expect.anything())
    expect(screen.getByText(/1 of 237 sites/)).toBeInTheDocument()
    expect(screen.queryByText(/not connected/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Live availability is not available here yet')).not.toBeInTheDocument()
  })

  it('signed out, offers sign-in for live availability and calls nothing', async () => {
    delete window.__CAMP_SCOUT_RUNTIME__
    renderDetail('yosemite-upper-pines')

    expect(await screen.findByRole('heading', { name: 'Live availability' })).toBeInTheDocument()
    expect(screen.getByText(/Sign in to see open nights and book a site/)).toBeInTheDocument()
    expect(fetchAvailability).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: /Book site/ })).not.toBeInTheDocument()
  })

  describe.each([
    ['signed in', true],
    ['signed out', false],
  ])('%s: watching for cancellations', (_state, signedIn) => {
    beforeEach(() => {
      if (!signedIn) delete window.__CAMP_SCOUT_RUNTIME__
    })

    it('is offered for a Recreation.gov campground', async () => {
      renderDetail('yosemite-upper-pines')
      expect(await screen.findByRole('heading', { name: 'Watch for cancellations' })).toBeInTheDocument()
    })

    it('is not offered for Sly Park, whose booking system we cannot read', async () => {
      renderDetail('sly-park')
      expect(await screen.findByRole('heading', { name: /Sly Park Recreation Area/ })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Watch for cancellations' })).not.toBeInTheDocument()
      expect(screen.queryByText(/watch this campground/i)).not.toBeInTheDocument()
    })
  })

  it.each([
    ['sly-park', 'Campground map (El Dorado Irrigation District)', 'https://www.eid.org/recreation/park-maps'],
    [
      'mount-tamalpais-pantoll',
      'Park map (California State Parks)',
      'https://www.parks.ca.gov/pages/471/files/MtTamalpais_Infosheet_11x17_FINAL.pdf',
    ],
  ])('links to the official map for %s beside the reservation link', async (id, name, href) => {
    delete window.__CAMP_SCOUT_RUNTIME__
    renderDetail(id)
    const link = await screen.findByRole('link', { name })
    expect(link).toHaveAttribute('href', href)
    expect(link.parentElement).toContainElement(screen.getByRole('link', { name: 'Reservation portal' }))
  })

  it('says when to book beside the reservation link, and says nothing for Sly Park', async () => {
    delete window.__CAMP_SCOUT_RUNTIME__
    const { unmount } = renderDetail('portola-redwoods')
    const line = await screen.findByText('Opens six months ahead at 8 a.m. Pacific.')
    expect(line.closest('section')).toContainElement(screen.getByRole('link', { name: 'Reservation portal' }))
    unmount()

    renderDetail('sly-park')
    expect(await screen.findByRole('link', { name: 'Reservation portal' })).toBeInTheDocument()
    expect(screen.queryByText('When to book:')).not.toBeInTheDocument()
  })

  it('shows not found for unknown id', async () => {
    renderDetail('unknown-campground')
    // Not curated -> tries the Recreation.gov-imported set (empty in tests),
    // then resolves to not-found.
    await waitFor(() =>
      expect(screen.getByText('Campground not found.')).toBeInTheDocument(),
    )
  })
})
