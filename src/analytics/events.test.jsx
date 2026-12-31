/**
 * Epic CG-1.2: guest actions in GA4. Before this, GA4 recorded page views only. The privacy rule is
 * the point of half these tests: an event carries a campground ID and signed-in state, nothing else.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

import { EVENT_NAMES, trackEvent } from './events'
import { AuthProvider, startGoogleSignIn } from '../contexts/AuthContext'
import CampgroundDetailPage from '../pages/CampgroundDetailPage'
import WatchesPage from '../pages/WatchesPage'
import SignInGate from '../components/SignInGate'
import LiveAvailability from '../components/LiveAvailability'
import WatchCreateForm from '../components/WatchCreateForm'
import { fetchAvailability } from '../api/availabilityClient.js'
import { createWatch, listAlerts, listWatches, WatchApiError } from '../api/watchClient.js'
import { campgrounds } from '../data/campgrounds.js'

jest.mock('../api/availabilityClient.js', () => ({
  ...jest.requireActual('../api/availabilityClient.js'),
  fetchAvailability: jest.fn(),
}))
jest.mock('../api/watchClient.js', () => ({
  ...jest.requireActual('../api/watchClient.js'),
  createWatch: jest.fn(),
  listAlerts: jest.fn(),
  listWatches: jest.fn(),
}))
jest.mock('../api/campgroundMediaClient', () => ({
  ...jest.requireActual('../api/campgroundMediaClient'),
  fetchMonthlyClimate: jest.fn(() => Promise.resolve({ elevationFt: 0, months: [] })),
  fetchCampgroundPhoto: jest.fn(() => Promise.resolve(null)),
}))
jest.mock('../api/summaryClient.js', () => ({
  ...jest.requireActual('../api/summaryClient.js'),
  fetchCampgroundSummary: jest.fn(() => Promise.reject(new Error('not under test'))),
}))
// jsdom cannot navigate, so the redirect to Google is replaced.
jest.mock('../contexts/AuthContext', () => ({
  ...jest.requireActual('../contexts/AuthContext'),
  startGoogleSignIn: jest.fn(),
}))

const UPPER_PINES = 'yosemite-upper-pines'

/** Events sent, as [name, params], without the page fields (they have their own tests). */
const sent = () =>
  window.gtag.mock.calls
    .filter(([kind]) => kind === 'event')
    .map(([, name, params]) => {
      const own = { ...params }
      delete own.page_location
      delete own.page_referrer
      return [name, own]
    })

function signIn(signedIn) {
  window.__CAMP_SCOUT_RUNTIME__ = signedIn
    ? { apiToken: 'tok', user: { email: 'camper@example.com' } }
    : {}
}

function renderDetail(id, signedIn) {
  signIn(signedIn)
  return render(
    <MemoryRouter initialEntries={[`/campgrounds/${id}?zip=95709&q=private`]}>
      <AuthProvider>
        <Routes>
          <Route path="/campgrounds/:id" element={<CampgroundDetailPage />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  )
}

const month = {
  platform: 'recgov',
  facilityId: '232447',
  month: '2027-01',
  fetchedAt: '2026-12-11T17:00:00.000Z',
  campgroundUrl: 'https://www.recreation.gov/camping/campgrounds/232447/availability',
  totalSites: 237,
  openSiteCount: 1,
  hasDates: true,
  truncated: false,
  nights: [{ date: '2027-01-14', openSites: 1 }],
  sites: [
    {
      siteId: '100',
      siteName: '044',
      loop: 'Upper Pines',
      openDates: ['2027-01-14'],
      bookUrl: 'https://www.recreation.gov/camping/campsites/100',
    },
  ],
}

beforeEach(() => {
  window.gtag = jest.fn()
  fetchAvailability.mockReset().mockResolvedValue(month)
  createWatch.mockReset()
  startGoogleSignIn.mockClear()
})
afterEach(() => {
  delete window.gtag
  delete window.__CAMP_SCOUT_RUNTIME__
})

describe('trackEvent', () => {
  it('sends campground ID and signed-in state only, whatever else it is given', () => {
    trackEvent('booking_click', {
      campgroundId: UPPER_PINES,
      signedIn: false,
      zip: '95709',
      query: 'near me',
      email: 'camper@example.com',
      latitude: 38.7,
    })
    expect(sent()).toEqual([['booking_click', { campground_id: UPPER_PINES, signed_in: false }]])
  })

  it.each(['camper@example.com', 'sites near 95709', '38.7,-120.5', '', null])(
    'leaves out a campground ID that is not an ID: %p',
    (campgroundId) => {
      trackEvent('sign_in_click', { campgroundId, signedIn: false })
      expect(sent()).toEqual([['sign_in_click', { signed_in: false }]])
    },
  )

  it('accepts every curated campground ID', () => {
    campgrounds.forEach((c) => trackEvent('booking_click', { campgroundId: c.id, signedIn: true }))
    expect(sent().map(([, p]) => p.campground_id)).toEqual(campgrounds.map((c) => c.id))
  })

  it('sends nothing for an event that is not one of the four', () => {
    trackEvent('search', { signedIn: true })
    expect(sent()).toEqual([])
    expect([...EVENT_NAMES].sort()).toEqual(['availability_view', 'booking_click', 'sign_in_click', 'watch_created'])
  })

  describe('page address and referrer', () => {
    const setReferrer = (value) =>
      Object.defineProperty(document, 'referrer', { value, configurable: true })
    afterEach(() => {
      window.history.replaceState(null, '', '/')
      delete document.referrer
    })
    const page = () => {
      trackEvent('sign_in_click', { signedIn: false })
      const { page_location, page_referrer } = window.gtag.mock.calls[0][2]
      return { page_location, page_referrer }
    }

    // Left out, gtag fills both in itself: the landing page, and the raw previous address.
    it('names the current page, with private query values removed from both', () => {
      window.history.replaceState(null, '', '/campgrounds?zip=95709&q=private&tag=lake')
      setReferrer('http://localhost/donation-success?session_id=cs_test_abc')
      expect(page()).toEqual({
        page_location: 'http://localhost/campgrounds?tag=lake',
        page_referrer: 'http://localhost/donation-success',
      })
    })

    it('always sets a referrer, so gtag never falls back to its own', () => {
      setReferrer('')
      expect(page().page_referrer).toBe('http://localhost/')
    })
  })

  it('never throws, so analytics cannot break sign-in or a saved watch', () => {
    window.gtag = jest.fn(() => {
      throw new Error('blocked')
    })
    expect(() => trackEvent('sign_in_click', { signedIn: false })).not.toThrow()
  })

  it('does nothing when GA has not started (local, staging, no Measurement ID)', () => {
    delete window.gtag
    expect(() => trackEvent('booking_click', { signedIn: true })).not.toThrow()
  })
})

describe('where the events fire', () => {
  it('availability_view: once per campground page, not once per month', async () => {
    renderDetail(UPPER_PINES, true)
    await screen.findByText(/1 of 237 sites/)
    await userEvent.click(screen.getByRole('button', { name: 'Next month' }))
    await waitFor(() => expect(fetchAvailability).toHaveBeenCalledTimes(2))
    await screen.findByText(/1 of 237 sites/)

    expect(sent()).toEqual([['availability_view', { campground_id: UPPER_PINES, signed_in: true }]])
  })

  it('availability_view: not sent when the booking site gave no answer', async () => {
    fetchAvailability.mockRejectedValue(new Error('down'))
    renderDetail(UPPER_PINES, true)
    await screen.findByText('down')
    expect(sent()).toEqual([])
  })

  it('availability_view: not sent for a campground still loading after a jump from another', async () => {
    const source = (facilityId) => ({ platform: 'recgov', facilityId, platformName: 'Recreation.gov' })
    const { rerender } = render(<LiveAvailability source={source('232447')} campgroundId={UPPER_PINES} />)
    await screen.findByText(/1 of 237 sites/)
    window.gtag.mockClear()

    fetchAvailability.mockRejectedValue(new Error('down'))
    rerender(<LiveAvailability source={source('234039')} campgroundId="lassen-manzanita-lake" />)
    await screen.findByText('down')
    expect(sent()).toEqual([])
  })

  it('booking_click: a site link and the full calendar', async () => {
    renderDetail(UPPER_PINES, true)
    fireEvent.click(await screen.findByRole('link', { name: /Book site 044/ }))
    fireEvent.click(screen.getByRole('link', { name: /full calendar on Recreation\.gov/ }))

    const bookings = sent().filter(([name]) => name === 'booking_click')
    expect(bookings).toEqual([
      ['booking_click', { campground_id: UPPER_PINES, signed_in: true }],
      ['booking_click', { campground_id: UPPER_PINES, signed_in: true }],
    ])
  })

  it('booking_click: Book on an alert names the watched campground, or none if the watch is gone', async () => {
    signIn(true)
    listWatches.mockResolvedValue([
      {
        id: 'w1', platform: 'flybook', facilityId: '356', campgroundName: 'Sly Park',
        startDate: '2027-06-01', endDate: '2027-06-05', minNights: 1, status: 'active',
        lastPolledAt: null, lastPollStatus: null, siteFilters: null, createdAt: '2026-12-01T00:00:00Z',
      },
    ])
    const alert = (id, watchId) => ({
      id, watchId, siteId: id, siteName: id, date: '2027-06-02', channel: 'push',
      deepLink: 'https://example.com/book', messageBody: null, deliveryStatus: 'sent',
      sentAt: '2026-12-11T18:00:00Z',
    })
    listAlerts.mockResolvedValue([alert('a1', 'w1'), alert('a2', 'deleted')])
    render(<MemoryRouter><AuthProvider><WatchesPage /></AuthProvider></MemoryRouter>)

    const links = await screen.findAllByRole('link', { name: 'Book' })
    links.forEach((link) => fireEvent.click(link))
    expect(sent()).toEqual([
      ['booking_click', { campground_id: 'sly-park', signed_in: true }],
      ['booking_click', { signed_in: true }],
    ])
  })

  it('booking_click: a guest using the reservation link', () => {
    renderDetail('van-damme-sp', false)
    fireEvent.click(screen.getByRole('link', { name: /Reservation portal/ }))
    expect(sent()).toEqual([['booking_click', { campground_id: 'van-damme-sp', signed_in: false }]])
  })

  it('sign_in_click: every prompt on a campground page names the campground', async () => {
    renderDetail(UPPER_PINES, false)
    const prompts = screen.getAllByRole('button', { name: /^Sign in to/ })
    expect(prompts).toHaveLength(3)
    for (const prompt of prompts) await userEvent.click(prompt)
    expect(sent()).toEqual(prompts.map(() => ['sign_in_click', { campground_id: UPPER_PINES, signed_in: false }]))
    expect(startGoogleSignIn).toHaveBeenCalledTimes(3)
  })

  it('sign_in_click: an unknown ID from the address bar is not sent', async () => {
    renderDetail('something-i-typed', false)
    await userEvent.click(await screen.findByRole('button', { name: /^Sign in to/ }))
    expect(sent()).toEqual([['sign_in_click', { signed_in: false }]])
  })

  it('sign_in_click: the full-page gate', async () => {
    signIn(false)
    render(<AuthProvider><SignInGate /></AuthProvider>)
    await userEvent.click(screen.getByRole('button', { name: /Sign in with Google/ }))
    expect(sent()).toEqual([['sign_in_click', { signed_in: false }]])
    expect(startGoogleSignIn).toHaveBeenCalledTimes(1)
  })

  describe('watch_created', () => {
    async function submit(props) {
      const { container } = render(<WatchCreateForm {...props} />)
      fireEvent.change(container.querySelector('#watch-start'), { target: { value: '2027-06-01' } })
      fireEvent.change(container.querySelector('#watch-end'), { target: { value: '2027-06-05' } })
      await userEvent.click(screen.getByRole('button', { name: /Watch for cancellations/ }))
    }
    const recgov = {
      prefillName: 'Upper Pines',
      prefillUrl: 'https://www.recreation.gov/camping/campgrounds/232447',
    }

    it('uses the same campground ID as the page, even when started from the Watches page', async () => {
      createWatch.mockResolvedValue({ id: 'w1', platform: 'recgov', facilityId: '232447' })
      await submit(recgov)
      await waitFor(() =>
        expect(sent()).toEqual([['watch_created', { campground_id: UPPER_PINES, signed_in: true }]]),
      )
    })

    it('names Sly Park, whose facility ID is only a Flybook account number', async () => {
      createWatch.mockResolvedValue({ id: 'w2', platform: 'flybook', facilityId: '356' })
      await submit({ prefillName: 'Sly Park', platform: 'flybook', facilityId: '356' })
      await waitFor(() =>
        expect(sent()).toEqual([['watch_created', { campground_id: 'sly-park', signed_in: true }]]),
      )
    })

    it('uses the Recreation.gov ID for an imported campground, as its page does', async () => {
      createWatch.mockResolvedValue({ id: 'w3', platform: 'recgov', facilityId: '1000' })
      await submit({ prefillName: 'Imported', prefillUrl: 'https://www.recreation.gov/camping/campgrounds/1000' })
      await waitFor(() =>
        expect(sent()).toEqual([['watch_created', { campground_id: '1000', signed_in: true }]]),
      )
    })

    it('is not sent when the watch was refused', async () => {
      createWatch.mockRejectedValue(new WatchApiError('Too many watches.', 400))
      await submit(recgov)
      expect(await screen.findByText('Too many watches.')).toBeInTheDocument()
      expect(sent()).toEqual([])
    })
  })
})
