/**
 * Guest actions in GA4 (Epic CG-1.2): the four things that show whether a visitor got value.
 *
 * Separate from gtag.js because that file reads import.meta, which jest cannot load. `window.gtag`
 * exists only after initAnalytics() has run on the production host, so elsewhere this does nothing.
 *
 * 🔴 PRIVACY: our fields are a campground ID and signed-in state, and nothing else. Never add a
 * ZIP, search text, coordinates, an email, dates, or a booking URL (see gaPrivacy.js).
 * The page address and referrer are set, sanitized, on every event. Left out, gtag fills them in
 * itself: the landing page's address, and the previous page's RAW one (e.g. ?session_id=cs_…).
 */

import { sanitizePageLocation } from './gaPrivacy.js';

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
  /** @type {Record<string, string | boolean>} */
  const params = {
    signed_in: Boolean(signedIn),
    page_location: sanitizePageLocation(w.location.href),
    page_referrer: sanitizePageLocation(w.document.referrer) || `${w.location.origin}/`,
  };
  if (campgroundId && CAMPGROUND_ID.test(campgroundId)) {
    params.campground_id = campgroundId;
  }
  try {
    w.gtag('event', name, params);
  } catch {
    // Analytics must never break sign-in, booking, or a watch that was just saved.
  }
}
