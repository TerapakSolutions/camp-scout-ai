import { getAllCampgrounds } from './campgroundData.js'
import { FLYBOOK_CAMPGROUNDS } from './flybookCampgrounds.js'
import { parseRecGovCampgroundId } from '../utils/recgov.js'

/**
 * The campground's page ID for a watch, so one campground has one ID in analytics. A watch stores the
 * booking platform's facility ID; a curated campground's page uses its own slug. An imported
 * Recreation.gov campground's page ID is its facility ID.
 */
export function campgroundIdForWatch(watch: { platform: string; facilityId: string }): string | null {
  if (watch.platform === 'flybook') {
    const site = Object.values(FLYBOOK_CAMPGROUNDS).find((c) => c.facilityId === watch.facilityId)
    return site?.campgroundId ?? null
  }
  if (watch.platform !== 'recgov') return null
  const curated = (getAllCampgrounds() as { id: string; reservationUrl: string }[]).find(
    (c) => parseRecGovCampgroundId(c.reservationUrl) === watch.facilityId,
  )
  return curated?.id ?? watch.facilityId
}
