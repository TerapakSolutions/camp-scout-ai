/**
 * Campground elevations, curated by hand from official pages. Each number is copied from the
 * quoted sentence on the page named beside it, checked on the date given. The model never supplies
 * an elevation: for an elevation question it gets this table, ranked, plus the campgrounds whose
 * official pages publish none.
 *
 * Why a table and not extraction from the knowledge documents (like pricing): on 2026-12-15 only 2
 * of the 23 campgrounds' documents stated a campground elevation, and a pattern over the rest
 * picked up a park-wide range (Bothe-Napa "300 to 2,000 feet") and trail climbs (Emerald Bay,
 * Van Damme).
 */
import { campgrounds } from '../campgrounds.js'

export interface CampgroundElevation {
  campgroundId: string
  campgroundName: string
  elevationFt: number
  /**
   * What the page gives the elevation OF. Only 3 pages give the campground's own; Donner's gives the
   * park's ("about 6,000 feet"), Silver Lake West's gives the lake's (the campground is "adjacent").
   */
  kind: 'campground' | 'park' | 'lake'
  /** The sentence on the official page, verbatim. */
  quote: string
  sourceName: string
  sourceUrl: string
  /** YYYY-MM-DD the page was fetched and the sentence checked. */
  checkedOn: string
}

// Checked 2026-12-15. Not listed, with reasons, in the PR: 17 campgrounds whose official pages give
// only a park range, a peak, a trail climb or nothing; and Sugar Pine Point, whose sourceUrl in
// campgrounds.js opens the Tahoe SRA page (page_id=504), not Ed Z'berg Sugar Pine Point (510).
export const CAMPGROUND_ELEVATIONS: CampgroundElevation[] = [
  {
    campgroundId: 'silver-lake-west',
    campgroundName: 'Silver Lake West Campground',
    elevationFt: 7200,
    kind: 'lake',
    quote: 'Silver Lake is located just off Highway 88 at an elevation of 7,200 feet in Amador County',
    sourceName: 'El Dorado Irrigation District',
    sourceUrl: 'https://www.eid.org/recreation/silver-lake',
    checkedOn: '2026-12-15',
  },
  {
    campgroundId: 'donner-memorial',
    campgroundName: 'Donner Memorial State Park Campground',
    elevationFt: 6000,
    kind: 'park',
    quote: 'Donner Memorial State Park is located in the scenic the Sierra Nevada mountain range at an elevation of about 6,000 feet.',
    sourceName: 'California State Parks',
    sourceUrl: 'https://www.parks.ca.gov/?page_id=503',
    checkedOn: '2026-12-15',
  },
  {
    campgroundId: 'lassen-manzanita-lake',
    campgroundName: 'Manzanita Lake Campground (Lassen Volcanic NP)',
    elevationFt: 5900,
    kind: 'campground',
    quote: 'Manzanita Lake Campground (elevation 5,900 ft.) is the largest campground in Lassen Volcanic National Park.',
    sourceName: 'Recreation.gov',
    sourceUrl: 'https://www.recreation.gov/camping/campgrounds/234039',
    checkedOn: '2026-12-15',
  },
  {
    campgroundId: 'ice-house-reservoir',
    campgroundName: 'Ice House Campground (Ice House Reservoir)',
    elevationFt: 5500,
    kind: 'campground',
    quote: 'Latitude: 38.829734 Longitude: -120.365699 Elevation 5,500',
    sourceName: 'U.S. Forest Service',
    sourceUrl: 'https://www.fs.usda.gov/r05/eldorado/recreation/ice-house-campground',
    checkedOn: '2026-12-15',
  },
  {
    campgroundId: 'yosemite-upper-pines',
    campgroundName: 'Upper Pines Campground (Yosemite NP)',
    elevationFt: 4000,
    kind: 'campground',
    quote: "Upper Pines Campground is located in breathtaking Yosemite National Park in Central California's rugged Sierra Nevada Mountain Range at an elevation of 4,000 feet.",
    sourceName: 'Recreation.gov',
    sourceUrl: 'https://www.recreation.gov/camping/campgrounds/232447',
    checkedOn: '2026-12-15',
  },
]

// "highest/lowest campground" must be adjacent ("highest rated campground" is not about elevation),
// and not followed by a price or rating word ("lowest campground fee"). "elevation gain/change/loss"
// is a trail's climb, not a campground's elevation.
const ELEVATION_WORDS =
  /\b(elevations?(?!\s+(gains?|changes?|loss|profile)\b)|altitudes?|above sea level|feet up|(highest|lowest) (campgrounds?|campsites?)(?!\s+(fees?|prices?|costs?|rates?|ratings?)\b))\b/i
// "how high (up) is/are X" is about elevation unless X is a condition or a price (Tier 1 on #134:
// "how high is the fire danger").
const HOW_HIGH = /\bhow high (?:up )?(?:is|are)\b(?!\s+(?:the |a |an )?(?:fire|danger|risk|river|water|creek|stream|lake level|prices?|fees?|costs?|rates?|chances?|odds|winds?|surf|tides?|snow|snowpack|demand|crowds?|bugs?|mosquito(?:e?s)?|temperatures?|temps?|humidity|uv|smoke|aqi|air quality)\b)/i

export function isElevationQuestion(question: string): boolean {
  return ELEVATION_WORDS.test(question) || HOW_HIGH.test(question)
}

/**
 * The entries an answer gets: all of them, or only the selected campground's (Tier 1 on #135: a
 * question about one campground listed every campground's elevation source).
 */
export function selectElevationEntries(campgroundId = ''): CampgroundElevation[] {
  if (!campgroundId || !campgrounds.some((campground) => campground.id === campgroundId)) {
    return CAMPGROUND_ELEVATIONS
  }
  return CAMPGROUND_ELEVATIONS.filter((entry) => entry.campgroundId === campgroundId)
}

const feet = (n: number) => `${n.toLocaleString('en-US')} ft`
const KIND_LABEL = { campground: 'campground elevation', park: "the park's elevation", lake: "the lake's elevation" }

/**
 * Compact on purpose (Tier 1 on #133): the section has its own room in the context, outside the
 * document budget, so it must stay small. The quotes stay in this file as the record.
 */
export function buildVerifiedElevationPromptSection(campgroundId = ''): string {
  const selected = campgrounds.find((campground) => campground.id === campgroundId)
  if (selected) {
    const [entry] = selectElevationEntries(campgroundId)
    return entry
      ? `Verified campground elevations (official source) for the selected campground:\n1. ${entry.campgroundName} — ${feet(entry.elevationFt)} (${KIND_LABEL[entry.kind]}) — ${entry.sourceName}`
      : `Verified campground elevations: No verified elevation on file for ${selected.name}.`
  }

  const ranked = [...CAMPGROUND_ELEVATIONS].sort((a, b) => b.elevationFt - a.elevationFt)
  const missing = campgrounds.length - ranked.length

  const lines = [
    `Verified campground elevations (official sources; ${ranked.length} of ${campgrounds.length} campgrounds publish one), highest first:`,
    ...ranked.map(
      (entry, index) => `${index + 1}. ${entry.campgroundName} — ${feet(entry.elevationFt)} (${KIND_LABEL[entry.kind]}) — ${entry.sourceName}`,
    ),
  ]
  if (missing > 0) {
    lines.push(`Any campground not listed here has no verified elevation on file (${missing} of ${campgrounds.length}).`)
  }
  return lines.join('\n')
}

export function buildElevationGuardrailRules(): string[] {
  return [
    "This question is about elevation. For a campground's elevation, use ONLY the elevations in the verified campground elevations section; never estimate or recall one.",
    "Trail climbs, park ranges and peaks stated in the excerpts may be cited as stated, but never as a campground's elevation.",
    'Rank or compare only the campgrounds listed there, and say that official elevations are published for only the number of campgrounds it states.',
    "Say when a number is the park's or the lake's elevation rather than the campground's, as the section marks it.",
    'Cite the organization named beside each elevation.',
  ]
}
