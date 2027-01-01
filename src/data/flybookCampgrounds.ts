/**
 * Sly Park moved its bookings off The Flybook, whose account now shows no open sites on any
 * date, so a watch on it would never alert. No page offers these watches and the watch API refuses
 * them (see FLYBOOK_ENABLED in watchRoute.ts). The mapping below stays for the analytics ID of a
 * watch (watchCampgroundId.ts).
 *
 * Campgrounds whose reservations run on The Flybook (go.theflybook.com) rather
 * than Recreation.gov. Unlike recgov (whose facility id is parseable from the
 * campground's reservationUrl), a Flybook campground's watch identity is the
 * Flybook ACCOUNT id — widget config, not present in the operator URL — so it
 * must be mapped here explicitly.
 *
 * `facilityId` (= the account id) is what the watch row stores and what the
 * flybookAdapter POSTs to RoomFinder. `entityId` is the booking entity guid from
 * the widget URL (`/Book/<accountId>/<entityId>/0`); kept for reference / a
 * future per-entity deep link.
 */
export interface FlybookWatchConfig {
  /** campground id in src/data/campgrounds.js */
  campgroundId: string
  /** The Flybook account id (stored as the watch facilityId). */
  facilityId: string
  /** Booking entity guid from the widget URL (reference only). */
  entityId?: string
}

export const FLYBOOK_CAMPGROUNDS: Record<string, FlybookWatchConfig> = {
  'sly-park': {
    campgroundId: 'sly-park',
    facilityId: '356',
    entityId: '7769c097-a91b-48f8-b916-6edfe28534b8',
  },
}
