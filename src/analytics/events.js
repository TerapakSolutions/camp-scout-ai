/**
 * Guest actions in GA4 (Epic CG-1.2): the four things that show whether a visitor got value.
 *
 * Separate from gtag.js because that file reads import.meta, which jest cannot load. `window.gtag`
 * exists only after initAnalytics() has run on the production host, so elsewhere this does nothing.
 *
 * 🔴 PRIVACY: an event carries a campground ID and signed-in state, and nothing else. Never add a
 * ZIP, search text, coordinates, an email, dates, or a booking URL (see gaPrivacy.js).
 */

export const EVENT_NAMES = Object.freeze([
  'availability_view',
  'booking_click',
  'sign_in_click',
  'watch_created',
]);

/** A curated slug ("sly-park") or a Recreation.gov facility ID ("232447"). */
const CAMPGROUND_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * @param {string} name  one of EVENT_NAMES
 * @param {{ campgroundId?: string | null, signedIn: boolean }} details
 */
export function trackEvent(name, { campgroundId, signedIn }) {
  const w = /** @type {any} */ (typeof window === 'undefined' ? null : window);
  if (!w || !w.gtag || !EVENT_NAMES.includes(name)) {
    return;
  }
  /** @type {{ campground_id?: string, signed_in: boolean }} */
  const params = { signed_in: Boolean(signedIn) };
  if (campgroundId && CAMPGROUND_ID.test(campgroundId)) {
    params.campground_id = campgroundId;
  }
  w.gtag('event', name, params);
}
