import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import WatchesPage from './WatchesPage'
import * as watchClient from '../api/watchClient'

jest.mock('../api/watchClient')
jest.mock('../components/WatchCampgroundPicker', () => function MockPicker() {
  return <div>campground-picker</div>
})

// The alert list used to print the stored status word as is ("unconfirmed", "skipped").
describe('how an alert outcome reads on the Watches page', () => {
  const alert = (id, deliveryStatus) => ({
    id,
    watchId: 'w1',
    siteId: id,
    siteName: `Site-${id}`,
    date: '2027-01-15',
    channel: 'sms',
    deepLink: null,
    deliveryStatus,
    sentAt: '2026-12-11T18:00:00Z',
  })

  beforeEach(() => {
    window.__CAMP_SCOUT_RUNTIME__ = { apiToken: 'tok' }
    watchClient.listWatches.mockResolvedValue([])
  })
  afterEach(() => {
    delete window.__CAMP_SCOUT_RUNTIME__
    jest.clearAllMocks()
  })

  it.each([
    ['sent', /· sent$/],
    ['failed', /· could not be sent$/],
    // Nobody knows whether it arrived, and the watcher will not send it again, so say what to do.
    ['unconfirmed', /· may not have arrived, check the booking site$/],
    ['skipped', /· not sent: no alert method was set up$/],
  ])('says a %s alert in plain words', async (status, expected) => {
    watchClient.listAlerts.mockResolvedValue([alert('a', status)])
    render(<MemoryRouter><WatchesPage /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText(/Site-a/)).toBeInTheDocument())
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it('shows a status it does not know as it is', async () => {
    watchClient.listAlerts.mockResolvedValue([alert('a', 'queued')])
    render(<MemoryRouter><WatchesPage /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText(/Site-a/)).toBeInTheDocument())
    expect(screen.getByText(/· queued$/)).toBeInTheDocument()
  })
})
