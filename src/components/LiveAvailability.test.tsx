import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import LiveAvailability, { addMonths, currentMonthKey } from './LiveAvailability'
import { AvailabilityApiError, fetchAvailability } from '../api/availabilityClient.js'

jest.mock('../api/availabilityClient.js', () => {
  const actual = jest.requireActual('../api/availabilityClient.js')
  return { ...actual, fetchAvailability: jest.fn() }
})

const mockFetch = fetchAvailability as jest.MockedFunction<typeof fetchAvailability>
const source = { platform: 'recgov' as const, facilityId: '232447', platformName: 'Recreation.gov' }
const thisMonth = currentMonthKey()

function availability(overrides: Record<string, unknown> = {}) {
  return {
    platform: 'recgov' as const,
    facilityId: '232447',
    month: thisMonth,
    fetchedAt: '2026-12-11T17:00:00.000Z',
    campgroundUrl: 'https://www.recreation.gov/camping/campgrounds/232447/availability',
    totalSites: 237,
    openSiteCount: 2,
    hasDates: true,
    truncated: false,
    nights: [
      { date: `${thisMonth}-14`, openSites: 2 },
      { date: `${thisMonth}-15`, openSites: 1 },
    ],
    sites: [
      {
        siteId: '100',
        siteName: '044',
        loop: 'Upper Pines',
        openDates: [`${thisMonth}-14`, `${thisMonth}-15`],
        bookUrl: 'https://www.recreation.gov/camping/campsites/100',
      },
      {
        siteId: '101',
        siteName: '045',
        openDates: [`${thisMonth}-14`],
        bookUrl: 'https://www.recreation.gov/camping/campsites/101',
      },
    ],
    ...overrides,
  }
}

describe('LiveAvailability', () => {
  beforeEach(() => mockFetch.mockReset())

  it('month helpers roll over the year', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01')
    expect(addMonths('2027-01', -1)).toBe('2026-12')
    expect(addMonths('2026-12', 12)).toBe('2027-12')
    expect(currentMonthKey(new Date('2027-01-01T05:00:00Z'))).toBe('2026-12')
  })

  it('shows open nights and a booking link per site', async () => {
    mockFetch.mockResolvedValue(availability())
    render(<LiveAvailability source={source} />)

    expect(screen.getByRole('status')).toHaveTextContent('Checking Recreation.gov')
    expect(await screen.findByText(/2 of 237 sites/)).toBeInTheDocument()
    expect(mockFetch).toHaveBeenCalledWith('recgov', '232447', thisMonth, expect.anything())
    expect(screen.getByRole('list', { name: 'Open nights' }).children).toHaveLength(2)
    expect(screen.getByRole('link', { name: /Book site 044/ })).toHaveAttribute(
      'href',
      'https://www.recreation.gov/camping/campsites/100',
    )
    expect(screen.getByRole('link', { name: /full calendar on Recreation.gov/ })).toHaveAttribute(
      'href',
      'https://www.recreation.gov/camping/campgrounds/232447/availability',
    )
    expect(screen.getByText(/checked at/)).toBeInTheDocument()
  })

  it('says fully booked and offers a watch', async () => {
    mockFetch.mockResolvedValue(availability({ openSiteCount: 0, nights: [], sites: [] }))
    const onWatch = jest.fn()
    render(<LiveAvailability source={source} onWatch={onWatch} />)

    expect(await screen.findByText(/Nothing is open/)).toHaveTextContent('All 237 sites are booked or closed')
    await userEvent.click(screen.getByRole('button', { name: 'Watch for a cancellation' }))
    expect(onWatch).toHaveBeenCalledTimes(1)
  })

  it('says no dates are listed, and does not offer a watch, when the platform published none', async () => {
    mockFetch.mockResolvedValue(availability({ openSiteCount: 0, nights: [], sites: [], hasDates: false }))
    render(<LiveAvailability source={source} onWatch={jest.fn()} />)

    expect(await screen.findByText(/lists no bookable nights/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing is open/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Watch for a cancellation' })).not.toBeInTheDocument()
  })

  it('shows the server message when the booking site fails, and no stale data', async () => {
    mockFetch.mockRejectedValue(
      new AvailabilityApiError('The booking site did not answer. Try again in a minute.', 502, 'upstream_failed'),
    )
    render(<LiveAvailability source={source} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('The booking site did not answer')
    expect(screen.queryByRole('link', { name: /Book site/ })).not.toBeInTheDocument()
  })

  it('moves a month at a time, and cannot go back before this month', async () => {
    mockFetch.mockResolvedValue(availability())
    render(<LiveAvailability source={source} />)
    await screen.findByText(/2 of 237 sites/)

    expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Next month' }))
    await waitFor(() =>
      expect(mockFetch).toHaveBeenLastCalledWith('recgov', '232447', addMonths(thisMonth, 1), expect.anything()),
    )
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeEnabled()
  })

  it('shows eight sites, then the rest on request', async () => {
    const sites = Array.from({ length: 11 }, (_, i) => ({
      siteId: String(i),
      siteName: `S${i}`,
      openDates: [`${thisMonth}-14`],
      bookUrl: `https://www.recreation.gov/camping/campsites/${i}`,
    }))
    mockFetch.mockResolvedValue(availability({ sites, openSiteCount: 11 }))
    render(<LiveAvailability source={source} />)

    await screen.findByText(/11 of 237 sites/)
    expect(screen.getAllByRole('link', { name: /Book site/ })).toHaveLength(8)
    await userEvent.click(screen.getByRole('button', { name: 'Show 3 more sites' }))
    expect(screen.getAllByRole('link', { name: /Book site/ })).toHaveLength(11)
  })
})

describe('LiveAvailability layout', () => {
  beforeEach(() => mockFetch.mockReset())

  // Seen on prod 2026-12-11: "Show 52 more sites" ran straight into "See the full calendar…".
  it('puts "show more" and the calendar link on separate lines', async () => {
    const sites = Array.from({ length: 11 }, (_, i) => ({
      siteId: String(i),
      siteName: `S${i}`,
      openDates: [`${thisMonth}-14`],
      bookUrl: `https://www.recreation.gov/camping/campsites/${i}`,
    }))
    mockFetch.mockResolvedValue(availability({ sites, openSiteCount: 11 }))
    render(<LiveAvailability source={source} />)

    const more = await screen.findByRole('button', { name: 'Show 3 more sites' })
    const calendar = screen.getByRole('link', { name: /full calendar on Recreation.gov/ })
    expect(more.className.split(' ')).toContain('block')
    expect(calendar.className.split(' ')).toContain('flex')
    expect(calendar.className.split(' ')).not.toContain('inline-flex')
  })
})
