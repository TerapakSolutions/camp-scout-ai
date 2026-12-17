/**
 * The server puts each page's JSON-LD in <head> (src/server/seo/pageMetaInjection.ts). Every public
 * page calls applyPageSeo on MOUNT, so anything applyPageSeo removes is removed on the first load too,
 * from the rendered DOM Google indexes. Pinned so the structured data survives the page's own mount.
 */
import { applyPageSeo } from './seo'
import { injectPageMeta } from '../server/seo/pageMetaInjection'

describe('applyPageSeo keeps the server-injected structured data', () => {
  // The fixture is the injector's REAL output, so it carries whatever attributes the server emits.
  const SERVER_HEAD = injectPageMeta('<head><title>x</title></head><div id="root"></div>', '/campgrounds/v', {
    version: 1,
    pages: {
      '/campgrounds/v': { title: 'V', description: 'd', canonical: 'https://x/v', h1: 'V', intro: '', jsonLd: [{ '@type': 'Campground' }] },
    },
  }).match(/<head>([\s\S]*)<\/head>/)[1]

  beforeEach(() => {
    document.head.innerHTML = SERVER_HEAD
  })

  it.each([
    [{ title: 'Van Damme', description: 'd', path: '/campgrounds/van-damme-sp' }],
    [{ title: 'Not found', noindex: true }],
  ])('after applyPageSeo(%o)', (seo) => {
    applyPageSeo(seo)
    expect(document.head.querySelectorAll('script[type="application/ld+json"]').length).toBe(1)
  })
})
