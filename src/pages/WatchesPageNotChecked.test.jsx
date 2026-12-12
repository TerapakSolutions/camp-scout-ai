import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

import WatchesPage from './WatchesPage'
import * as watchClient from '../api/watchClient'
import { PAUSED_POLL_STATUS } from '../server/availability/watchStatusText'

jest.mock('../api/watchClient')
jest.mock('../components/WatchCampgroundPicker', () => function MockPicker() {
  return <div>campground-picker</div>
})

// A watch that has never been read can still have something to say: the booking site is refusing
// us and the watch is waiting. The page showed only "Not checked yet" and hid the reason.
describe('a watch that has not been checked yet', () => {
  const watch = (over) => ({
    id: 'w1',
    platform: 'recgov',
    facilityId: '232447',
    campgroundName: 'Upper Pines',
    startDate: '2027-01-15',
    endDate: '2027-01-22',
    minNights: 1,
    status: 'active',
    lastPolledAt: null,
    lastPollStatus: null,
    createdAt: '2026-12-11T00:00:00Z',
    ...over,
  })

  beforeEach(() => {
    window.__CAMP_SCOUT_RUNTIME__ = { apiToken: 'tok' }
    watchClient.listAlerts.mockResolvedValue([])
  })
  afterEach(() => {
    delete window.__CAMP_SCOUT_RUNTIME__
    jest.clearAllMocks()
  })

  it('shows why, when the watcher has left a reason', async () => {
    watchClient.listWatches.mockResolvedValue([
      watch({ lastPollStatus: PAUSED_POLL_STATUS }),
    ])
    render(<MemoryRouter><WatchesPage /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText('Upper Pines')).toBeInTheDocument())
    expect(
      screen.getByText(`Not checked yet · ${PAUSED_POLL_STATUS}`),
    ).toBeInTheDocument()
  })

  it('says only "Not checked yet" when there is no reason', async () => {
    watchClient.listWatches.mockResolvedValue([watch()])
    render(<MemoryRouter><WatchesPage /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText('Upper Pines')).toBeInTheDocument())
    expect(screen.getByText('Not checked yet')).toBeInTheDocument()
  })
})
