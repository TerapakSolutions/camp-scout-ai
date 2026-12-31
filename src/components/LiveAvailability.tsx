import React, { useEffect, useRef, useState } from 'react'
import { FiChevronLeft, FiChevronRight, FiExternalLink } from 'react-icons/fi'

import { trackEvent } from '../analytics/events'
import { fetchAvailability, type LiveAvailability as Availability } from '../api/availabilityClient.js'
import { useAuth } from '../contexts/AuthContext'
import type { LiveAvailabilitySource } from '../utils/liveAvailability.js'

const TIME_ZONE = 'America/Los_Angeles'
const MAX_MONTHS_AHEAD = 12
const SITES_SHOWN = 8

/** 'YYYY-MM' for now, in Pacific time (the booking platforms' day). */
export function currentMonthKey(now: Date = new Date()): string {
  // formatToParts, not a formatted string: the order and separators of a formatted date vary by browser.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now)
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}`
}

export function addMonths(monthKey: string, months: number): string {
  const [year, month] = monthKey.split('-').map(Number)
  const index = year * 12 + (month - 1) + months
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

function monthLabel(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, 15)).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function nightLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function checkedAt(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; data: Availability }
  | { status: 'error'; message: string }

interface Props {
  source: LiveAvailabilitySource
  /** The campground's page ID, for analytics. */
  campgroundId?: string
  /** Shown when nothing is open: opens the page's "Watch for cancellations" form. */
  onWatch?: () => void
}

/** Open nights and bookable sites for one campground, a month at a time. */
export default function LiveAvailability({ source, campgroundId, onWatch }: Props) {
  const { isAuthenticated } = useAuth()
  const firstMonth = currentMonthKey()
  const lastMonth = addMonths(firstMonth, MAX_MONTHS_AHEAD)
  const [month, setMonth] = useState(firstMonth)
  const [state, setState] = useState<State>({ status: 'loading' })
  const [showAllSites, setShowAllSites] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'loading' })
    setShowAllSites(false)
    fetchAvailability(source.platform, source.facilityId, month, controller.signal)
      .then((data) => setState({ status: 'ready', data }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setState({
          status: 'error',
          message: err instanceof Error ? err.message : 'Could not load availability.',
        })
      })
    return () => controller.abort()
  }, [source.platform, source.facilityId, month])

  const data = state.status === 'ready' ? state.data : null
  const sites = data ? (showAllSites ? data.sites : data.sites.slice(0, SITES_SHOWN)) : []

  // One view per campground, on the first answer: not per month, and not when the site didn't answer.
  // `data` is the last campground's until the new one loads, so check whose it is.
  const hasAnswer = data?.facilityId === source.facilityId
  const viewed = useRef<string | null>(null)
  useEffect(() => {
    if (!hasAnswer || viewed.current === source.facilityId) return
    viewed.current = source.facilityId
    trackEvent('availability_view', { campgroundId, signedIn: isAuthenticated })
  }, [hasAnswer, source.facilityId, campgroundId, isAuthenticated])

  const trackBooking = () => trackEvent('booking_click', { campgroundId, signedIn: isAuthenticated })

  return (
    <section
      aria-label="Live availability"
      className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-medium text-gray-900">Live availability</h3>
          <p className="text-xs text-gray-500">
            {data
              ? `From ${source.platformName}, checked at ${checkedAt(data.fetchedAt)}. Sites can go fast.`
              : `From ${source.platformName}.`}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Previous month"
            disabled={month <= firstMonth}
            onClick={() => setMonth(addMonths(month, -1))}
            className="rounded border border-gray-200 p-1.5 text-gray-700 hover:bg-gray-50 disabled:opacity-40"
          >
            <FiChevronLeft />
          </button>
          <span className="min-w-[9rem] text-center text-sm font-medium text-gray-900">
            {monthLabel(month)}
          </span>
          <button
            type="button"
            aria-label="Next month"
            disabled={month >= lastMonth}
            onClick={() => setMonth(addMonths(month, 1))}
            className="rounded border border-gray-200 p-1.5 text-gray-700 hover:bg-gray-50 disabled:opacity-40"
          >
            <FiChevronRight />
          </button>
        </div>
      </div>

      {state.status === 'loading' && (
        <p role="status" className="text-sm text-gray-600">
          Checking {source.platformName}…
        </p>
      )}

      {state.status === 'error' && (
        <p role="alert" className="text-sm text-amber-800">
          {state.message}
        </p>
      )}

      {data && data.openSiteCount === 0 && (
        <div className="space-y-2">
          <p className="text-sm text-gray-800">
            {data.hasDates
              ? `Nothing is open in ${monthLabel(month)}. All ${data.totalSites} sites are booked or closed.`
              : `${source.platformName} lists no bookable nights for ${monthLabel(month)}. The campground may be closed for the season, or the dates may not be released yet.`}
          </p>
          {onWatch && data.hasDates && (
            <button
              type="button"
              onClick={onWatch}
              className="rounded-lg bg-green-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-green-800"
            >
              Watch for a cancellation
            </button>
          )}
        </div>
      )}

      {data && data.openSiteCount > 0 && (
        <>
          <p className="text-sm text-gray-800">
            <span className="font-semibold">
              {data.openSiteCount} of {data.totalSites} sites
            </span>{' '}
            have an open night in {monthLabel(month)}.
          </p>

          <ul aria-label="Open nights" className="flex flex-wrap gap-1.5">
            {data.nights.map((night) => (
              <li
                key={night.date}
                className="rounded-full bg-green-50 px-2.5 py-1 text-xs font-medium text-green-900"
              >
                {nightLabel(night.date)} · {night.openSites} {night.openSites === 1 ? 'site' : 'sites'}
              </li>
            ))}
          </ul>

          <ul aria-label="Open sites" className="divide-y divide-gray-100 rounded-lg border border-gray-100">
            {sites.map((site) => (
              <li key={site.siteId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900">
                    Site {site.siteName}
                    {site.loop ? ` · ${site.loop}` : ''}
                  </p>
                  <p className="text-xs text-gray-600">
                    {site.openDates.length} open {site.openDates.length === 1 ? 'night' : 'nights'}:{' '}
                    {site.openDates.slice(0, 6).map(nightLabel).join(', ')}
                    {site.openDates.length > 6 ? ` and ${site.openDates.length - 6} more` : ''}
                  </p>
                </div>
                <a
                  href={site.bookUrl}
                  onClick={trackBooking}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex shrink-0 items-center rounded-lg bg-green-700 px-3 py-1.5 text-sm font-semibold text-white hover:bg-green-800"
                >
                  Book site {site.siteName}
                  <FiExternalLink className="ml-1" size={13} />
                </a>
              </li>
            ))}
          </ul>

          {!showAllSites && data.sites.length > SITES_SHOWN && (
            <button
              type="button"
              onClick={() => setShowAllSites(true)}
              className="block text-sm font-medium text-green-700 underline hover:text-green-900"
            >
              Show {data.sites.length - SITES_SHOWN} more sites
            </button>
          )}
          {showAllSites && data.truncated && (
            <p className="text-xs text-gray-500">
              Showing the {data.sites.length} sites with the most open nights.
            </p>
          )}
        </>
      )}

      {data && (
        <a
          href={data.campgroundUrl}
          onClick={trackBooking}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 flex w-fit items-center text-sm text-green-700 hover:text-green-900"
        >
          See the full calendar on {source.platformName}
          <FiExternalLink className="ml-1" size={14} />
        </a>
      )}
    </section>
  )
}
