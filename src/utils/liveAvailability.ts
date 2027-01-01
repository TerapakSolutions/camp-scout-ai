/**
 * Which booking platform, if any, we can read live availability from for a campground.
 * Client-safe (no server imports). The server route is src/server/api/availabilityRoute.ts.
 *
 * - Recreation.gov: the facility id is in the campground's reservation URL. One request returns
 *   a whole month.
 * - ReserveCalifornia (California state parks): not available. Their provider refuses requests
 *   from our server, so those campgrounds return null here.
 * - The Flybook: not available on a page. Its adapter makes one request per NIGHT, spaced out, so
 *   a month takes far too long for a page load. Its watches are off too (see watchRoute.ts).
 */
import { parseRecGovCampgroundId } from './recgov.js'

export interface LiveAvailabilitySource {
  platform: 'recgov'
  facilityId: string
  /** Name for "Book on …" and "See all on …". */
  platformName: string
}

export function liveAvailabilitySource(
  campground: { id: string; reservationUrl?: string | null } | null | undefined,
): LiveAvailabilitySource | null {
  if (!campground) return null
  const recGovId = parseRecGovCampgroundId(campground.reservationUrl)
  if (recGovId) return { platform: 'recgov', facilityId: recGovId, platformName: 'Recreation.gov' }
  return null
}

/** True for California state parks, which book through ReserveCalifornia. */
export function isReserveCalifornia(reservationUrl: string | null | undefined): boolean {
  return /reservecalifornia\.com/i.test(reservationUrl ?? '')
}
