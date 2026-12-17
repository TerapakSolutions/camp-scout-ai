/** @jest-environment node */
/**
 * Epic TB.2 (2026-12-17). Measured live: every CampScout page, e.g. /campgrounds/van-damme-sp,
 * reached a crawler as the same 557-byte shell titled "Camp Scout AI", with no H1, canonical or
 * JSON-LD. The per-page copy existed only in useEffect calls. This module is the one source that
 * the pages and the build both read.
 */
import { campgrounds } from '../data/campgrounds.js'
import {
  campgroundSeo,
  CAMPGROUNDS_SEO,
  SUPPORT_SEO,
  HOME_SEO,
  buildPageManifest,
  TERAPAK_ORGANIZATION_ID,
} from './pageMeta.js'
import { SITE_NAME, DEFAULT_DESCRIPTION } from './seo.js'

const vanDamme = campgrounds.find((c) => c.id === 'van-damme-sp')

describe('page SEO copy (the strings the pages already used)', () => {
  it('a campground keeps its existing title and description', () => {
    expect(campgroundSeo(vanDamme)).toEqual({
      title: `Van Damme State Park Campground, Mendocino Coast — ${SITE_NAME}`,
      description:
        'Van Damme State Park Campground in Mendocino Coast: amenities, rules, dog policy and official reservation links.',
      path: '/campgrounds/van-damme-sp',
    })
  })

  it('the static pages keep theirs', () => {
    expect(CAMPGROUNDS_SEO.path).toBe('/campgrounds')
    expect(CAMPGROUNDS_SEO.title).toBe(`Browse Northern California Campgrounds — ${SITE_NAME}`)
    expect(SUPPORT_SEO.title).toBe(`Support CampScout.ai — ${SITE_NAME}`)
    expect(HOME_SEO).toEqual({ title: SITE_NAME, description: DEFAULT_DESCRIPTION, path: '/' })
  })
})

describe('the build manifest', () => {
  const manifest = JSON.parse(JSON.stringify(buildPageManifest(campgrounds)))
  const page = (p) => manifest.pages[p]
  const types = (p) => page(p).jsonLd.map((b) => b['@type'])

  it('has an entry for every sitemap URL: /, /campgrounds, /support and every campground', () => {
    const expected = ['/', '/campgrounds', '/support', ...campgrounds.map((c) => `/campgrounds/${c.id}`)]
    expect(Object.keys(manifest.pages).sort()).toEqual(expected.sort())
  })

  it('gives each campground a distinct title, an absolute canonical, and its name as the H1', () => {
    const titles = campgrounds.map((c) => page(`/campgrounds/${c.id}`).title)
    expect(new Set(titles).size).toBe(campgrounds.length)
    expect(page('/campgrounds/van-damme-sp').canonical).toBe(
      'https://campscout.terapak.com/campgrounds/van-damme-sp',
    )
    expect(page('/campgrounds/van-damme-sp').h1).toBe('Van Damme State Park Campground')
    expect(page('/campgrounds/van-damme-sp').intro).toContain(vanDamme.notes)
  })

  it('describes each campground as a Campground, with no rating we do not have', () => {
    const block = page('/campgrounds/van-damme-sp').jsonLd.find((b) => b['@type'] === 'Campground')
    expect(block).toMatchObject({
      '@context': 'https://schema.org',
      name: 'Van Damme State Park Campground',
      url: 'https://campscout.terapak.com/campgrounds/van-damme-sp',
    })
    expect(JSON.stringify(manifest)).not.toMatch(/aggregateRating|"review"/)
  })

  /**
   * `/` client-redirects to /campgrounds (<Navigate>), which then sets its own canonical. A raw
   * self-canonical on `/` would contradict that, so `/` declares none.
   */
  it('declares no canonical for /, which the client redirects to /campgrounds', () => {
    expect(page('/').canonical).toBeUndefined()
    expect(page('/').h1).toBe(SITE_NAME)
    expect(page('/').jsonLd.length).toBe(2)
  })

  it('puts WebSite + WebApplication on the home page only, published by Terapak', () => {
    expect(types('/').sort()).toEqual(['WebApplication', 'WebSite'])
    const site = page('/').jsonLd.find((b) => b['@type'] === 'WebSite')
    expect(site.name).toBe(SITE_NAME)
    expect(site.alternateName).toEqual(['CampScout', 'CampScout.ai'])
    expect(site.publisher['@id']).toBe(TERAPAK_ORGANIZATION_ID)
    expect(types('/campgrounds')).not.toContain('WebSite')
    expect(types('/campgrounds/van-damme-sp')).not.toContain('WebSite')
  })
})
