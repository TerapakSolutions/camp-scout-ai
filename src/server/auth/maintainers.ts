/**
 * Maintainer list for the ops routes (`/metrics`, `/api/ai/*`). Those routes
 * show AI spend, usage totals and client IP addresses, so sign-in alone isn't enough:
 * since 2026-10-30 any Google account can sign in (see allowlist.ts).
 *
 * Unlike ALLOWED_EMAILS, "no list" means NOBODY. MAINTAINER_EMAILS is a
 * comma-separated list; leave it unset and the ops routes are closed.
 */
export const MAINTAINER_EMAILS_ENV = 'MAINTAINER_EMAILS'

export function isMaintainerEmail(email: string | null | undefined): boolean {
  const normalized = (email ?? '').trim().toLowerCase()
  if (!normalized) return false
  const raw = process.env[MAINTAINER_EMAILS_ENV]?.trim()
  if (!raw) return false // no list configured => closed
  return raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(normalized)
}
