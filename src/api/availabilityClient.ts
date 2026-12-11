/**
 * Client for GET /api/availability (live availability for one campground-month).
 * Server contract: src/server/api/availabilityRoute.ts. Signed-in users only.
 */
import { buildApiRequestHeaders } from './apiAuth.js'

export class AvailabilityApiError extends Error {
  statusCode: number
  code: string | null
  constructor(message: string, statusCode: number, code: string | null) {
    super(message)
    this.name = 'AvailabilityApiError'
    this.statusCode = statusCode
    this.code = code
  }
}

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

export interface LiveAvailability {
  platform: 'recgov'
  facilityId: string
  month: string
  fetchedAt: string
  campgroundUrl: string
  totalSites: number
  openSiteCount: number
  nights: OpenNight[]
  sites: OpenSite[]
  truncated: boolean
  hasDates: boolean
}

export async function fetchAvailability(
  platform: string,
  facilityId: string,
  month: string,
  signal?: AbortSignal,
): Promise<LiveAvailability> {
  const query = new URLSearchParams({ platform, facilityId, month })
  const response = await fetch(`/api/availability?${query}`, {
    headers: buildApiRequestHeaders(),
    signal,
  })
  const data = (await response.json().catch(() => ({}))) as LiveAvailability & {
    error?: string
    code?: string
  }
  if (!response.ok) {
    throw new AvailabilityApiError(
      typeof data?.error === 'string' ? data.error : 'Could not load availability.',
      response.status,
      typeof data?.code === 'string' ? data.code : null,
    )
  }
  return data
}
