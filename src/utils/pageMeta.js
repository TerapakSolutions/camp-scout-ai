/**
 * Per-page SEO copy and structured data: ONE source, read by two consumers (Epic TB.2, 2026-12-17).
 *
 *  1. The pages, which pass these to `applyPageSeo` (client side, for in-app navigation).
 *  2. The build (`scripts/generate-page-meta.mjs`), which writes `buildPageManifest()` to
 *     `dist/page-meta.json`. `src/server/seo/pageMetaInjection.ts` puts it into the RAW HTML.
 *
 * Measured live 12-17: every CampScout page, e.g. /campgrounds/van-damme-sp, reached a crawler as the
 * same 557-byte shell titled "Camp Scout AI", with no H1, no canonical and no JSON-LD. The copy below
 * is the copy the pages already set in a useEffect; it is not new.
 *
 * ⚠️ NO DOM AND NO BUNDLER-ONLY IMPORTS. Node runs this file at build time, so imports carry their
 * `.js` extension and nothing here touches `window` or `document`.
 */
import { SITE_ORIGIN, SITE_NAME, DEFAULT_DESCRIPTION, buildCanonicalUrl } from './seo.js'

/**
 * The parent company. terapak.com will carry the full Organization (Epic TB.1); until then this
 * node names it, so `publisher` points at a described entity rather than a bare id.
 */
export const TERAPAK_ORGANIZATION_ID = 'https://terapak.com/#organization'
const TERAPAK_ORGANIZATION = {
  '@type': 'Organization',
  '@id': TERAPAK_ORGANIZATION_ID,
  name: 'Terapak Solutions',
  url: 'https://terapak.com/',
}

export const WEBSITE_ID = `${SITE_ORIGIN}/#website`

export const HOME_SEO = { title: SITE_NAME, description: DEFAULT_DESCRIPTION, path: '/' }

export const CAMPGROUNDS_SEO = {
  title: `Browse Northern California Campgrounds — ${SITE_NAME}`,
  description:
    'Browse Northern California campgrounds by region, amenity and tag, with official park sources and reservation links.',
  path: '/campgrounds',
}

export const SUPPORT_SEO = {
  title: `Support CampScout.ai — ${SITE_NAME}`,
  description: 'CampScout.ai is free for everyone. Support hosting, campground data and future improvements.',
  path: '/support',
}

/** @param {{ id: string, name: string, region: string }} campground */
export function campgroundSeo(campground) {
  return {
    title: `${campground.name}, ${campground.region} — ${SITE_NAME}`,
    description: `${campground.name} in ${campground.region}: amenities, rules, dog policy and official reservation links.`,
    path: `/campgrounds/${campground.id}`,
  }
}

/** The text the detail page shows when a campground has no notes. */
export const CAMPGROUND_NOTES_FALLBACK = 'Recreation.gov campground. See the official page for full details.'

function homeJsonLd() {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      '@id': WEBSITE_ID,
      name: SITE_NAME,
      alternateName: ['CampScout', 'CampScout.ai'],
      url: `${SITE_ORIGIN}/`,
      publisher: TERAPAK_ORGANIZATION,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: SITE_NAME,
      url: `${SITE_ORIGIN}/`,
      applicationCategory: 'TravelApplication',
      operatingSystem: 'Web',
      description: DEFAULT_DESCRIPTION,
      isAccessibleForFree: true,
      publisher: { '@id': TERAPAK_ORGANIZATION_ID },
    },
  ]
}

/**
 * 🔴 NO `aggregateRating` OR `review`: CampScout has no reviews. Fabricated rating markup is a
 * Google manual-action category, and untrue. Pinned by test.
 * @param {{ id: string, name: string, region: string, notes?: string, amenities?: string[], dogPolicy?: string }} campground
 */
function campgroundJsonLd(campground) {
  const url = buildCanonicalUrl(`/campgrounds/${campground.id}`)
  /** @type {Record<string, unknown>} */
  const block = {
    '@context': 'https://schema.org',
    '@type': 'Campground',
    name: campground.name,
    url,
    description: campground.notes || CAMPGROUND_NOTES_FALLBACK,
    containedInPlace: { '@type': 'Place', name: campground.region },
  }
  if (campground.amenities && campground.amenities.length) {
    block.amenityFeature = campground.amenities.map((name) => ({
      '@type': 'LocationFeatureSpecification',
      name,
      value: true,
    }))
  }
  if (campground.dogPolicy) block.petsAllowed = campground.dogPolicy
  return block
}

/**
 * @param {{ title: string, description: string, path: string }} seo @param {string} h1 @param {string} intro
 * @param {object[]} jsonLd @param {{ canonical?: boolean }} [options]
 */
function entry(seo, h1, intro, jsonLd, { canonical = true } = {}) {
  return {
    title: seo.title,
    description: seo.description,
    ...(canonical ? { canonical: buildCanonicalUrl(seo.path) } : {}),
    h1,
    intro,
    jsonLd,
  }
}

/**
 * The JSON the build writes to `dist/page-meta.json`: one entry per sitemap URL.
 * @param {Array<{ id: string, name: string, region: string, notes?: string, amenities?: string[], dogPolicy?: string }>} campgrounds
 */
export function buildPageManifest(campgrounds) {
  /** @type {Record<string, ReturnType<typeof entry>>} */
  const pages = {
    // `/` client-redirects to /campgrounds (<Navigate> in AppRoutes), which sets its own canonical.
    // A raw self-canonical here would contradict it, so `/` declares none.
    '/': entry(HOME_SEO, SITE_NAME, DEFAULT_DESCRIPTION, homeJsonLd(), { canonical: false }),
    '/campgrounds': entry(CAMPGROUNDS_SEO, 'Browse Campgrounds', CAMPGROUNDS_SEO.description, []),
    '/support': entry(SUPPORT_SEO, 'Support', SUPPORT_SEO.description, []),
  }
  for (const campground of campgrounds) {
    const seo = campgroundSeo(campground)
    pages[seo.path] = entry(
      seo,
      campground.name,
      `${campground.region}. ${campground.notes || CAMPGROUND_NOTES_FALLBACK}`,
      [campgroundJsonLd(campground)],
    )
  }
  return { version: 1, pages }
}
