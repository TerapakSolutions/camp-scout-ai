import React from 'react'
import { FiAlertCircle, FiCheckCircle } from 'react-icons/fi'
import { isReserveCalifornia, liveAvailabilitySource } from '../utils/liveAvailability'

/**
 * Says, per campground, whether we can show live availability.
 *
 * - With a `campground` we can read (Recreation.gov): `compact` shows a green
 *   "Live availability" label; the full form renders nothing, because the page shows the
 *   availability itself (LiveAvailability).
 * - With a `campground` we cannot read (California state parks, operator sites): says so. The full
 *   form renders nothing if its sites are only first come, first served.
 * - With no `campground` (the list page): one line on what is and is not connected.
 *   `needsSignIn` adds that open nights need a session.
 *
 * @param {{ campground?: { id: string, reservationUrl?: string | null, whenToBook?: { window?: string } } | null, compact?: boolean, needsSignIn?: boolean }} props
 */
export default function AvailabilityNotice({ campground = null, compact = false, needsSignIn = false }) {
  if (!campground) {
    return (
      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-green-900"
      >
        <FiCheckCircle className="mt-0.5 flex-shrink-0 text-green-700" size={20} />
        <div>
          <p className="font-semibold">Live availability for Recreation.gov campgrounds</p>
          <p className="mt-1 text-sm text-green-800">
            Open a campground marked &ldquo;Live availability&rdquo;{needsSignIn ? ' and sign in' : ''} to
            see open nights and book a site.
            California state parks are not connected yet; use their reservation link.
          </p>
        </div>
      </div>
    )
  }

  const live = liveAvailabilitySource(campground) !== null

  if (compact) {
    return live ? (
      <p className="inline-flex items-center gap-1 text-xs font-medium text-green-800 bg-green-50 border border-green-200 rounded px-2 py-1">
        <FiCheckCircle className="flex-shrink-0" />
        Live availability
      </p>
    ) : (
      <p className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
        <FiAlertCircle className="flex-shrink-0" />
        Check official site
      </p>
    )
  }

  if (live) return null

  // Only first come, first served: there are no openings to check online.
  if (campground.whenToBook && !campground.whenToBook.window) return null

  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-amber-900"
    >
      <FiAlertCircle className="mt-0.5 flex-shrink-0 text-amber-600" size={20} />
      <div>
        <p className="font-semibold">Live availability is not available here yet</p>
        <p className="mt-1 text-sm text-amber-800">
          {isReserveCalifornia(campground.reservationUrl)
            ? 'California state parks book through ReserveCalifornia, which we cannot read yet.'
            : 'This campground books through a site we cannot read yet.'}{' '}
          Use the reservation link below to check openings.
        </p>
      </div>
    </div>
  )
}
