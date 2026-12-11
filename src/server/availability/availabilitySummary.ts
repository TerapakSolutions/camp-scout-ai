/**
 * Turn one campground-month of normalized availability into what the campground page shows:
 * how many sites are open each night, and which sites, with a link to book each one.
 *
 * Pure: `today` is passed in ('YYYY-MM-DD'), so nights that have already passed are left out
 * without this module reading the clock.
 */
import type { NormalizedAvailability } from './types.js'

export interface OpenNight {
  date: string
  openSites: number
}

export interface OpenSite {
  siteId: string
  siteName: string
  loop?: string
  siteType?: string
  maxPeople?: number
  openDates: string[]
  bookUrl: string
}

export interface AvailabilitySummary {
  totalSites: number
  /** Sites with at least one open night from today on. */
  openSiteCount: number
  nights: OpenNight[]
  /** Open sites, most open nights first; at most `maxSites` of them. */
  sites: OpenSite[]
  /** True when `sites` was cut to `maxSites`. The counts are never cut. */
  truncated: boolean
  /**
   * False when no site carries any night from today on. That is "the platform has published no
   * dates for this month" (closed for the season, or not released yet), which is a different
   * answer from "every night is booked".
   */
  hasDates: boolean
}

export interface SummarizeOptions {
  today: string
  bookUrlFor: (siteId: string) => string
  maxSites?: number
}

export const DEFAULT_MAX_SITES = 60

export function summarizeAvailability(
  availability: NormalizedAvailability,
  options: SummarizeOptions,
): AvailabilitySummary {
  const maxSites = options.maxSites ?? DEFAULT_MAX_SITES
  const perNight = new Map<string, number>()
  const open: OpenSite[] = []
  let hasDates = false

  const all = Object.values(availability)
  for (const site of all) {
    const openDates: string[] = []
    for (const [date, status] of Object.entries(site.dates)) {
      if (date < options.today) continue
      hasDates = true
      if (status !== 'available') continue
      openDates.push(date)
      perNight.set(date, (perNight.get(date) ?? 0) + 1)
    }
    if (openDates.length === 0) continue
    openDates.sort()
    open.push({
      siteId: site.siteId,
      siteName: site.siteName,
      loop: site.loop,
      siteType: site.siteType,
      maxPeople: site.maxPeople,
      openDates,
      bookUrl: options.bookUrlFor(site.siteId),
    })
  }

  open.sort(
    (a, b) =>
      b.openDates.length - a.openDates.length ||
      a.siteName.localeCompare(b.siteName, undefined, { numeric: true }),
  )

  return {
    totalSites: all.length,
    openSiteCount: open.length,
    nights: [...perNight.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, openSites]) => ({ date, openSites })),
    sites: open.slice(0, maxSites),
    truncated: open.length > maxSites,
    hasDates,
  }
}
