/**
 * Status text the watcher writes on a watch and the Watches page shows as is. It lives in a file
 * with no imports, so a page test can read it without loading the rest of the server. It must
 * stay under src/server: the production image ships only part of src to the server.
 */

/** Shown on a watch that was skipped because its booking site refused us. */
export const PAUSED_POLL_STATUS = 'paused: the booking site refused us; retrying soon'
