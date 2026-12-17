/**
 * Tier 1 follow-up on #137: the server puts a page's JSON-LD in <head> (marked data-ssr). After a
 * client-side navigation that block would describe the PREVIOUS page, so applyPageSeo drops it.
 */
import { applyPageSeo } from './seo'

describe('applyPageSeo and server-injected structured data', () => {
  beforeEach(() => {
    document.head.innerHTML =
      '<script type="application/ld+json" data-ssr>{"@type":"Campground"}</script>' +
      '<script type="application/ld+json">{"@type":"Other"}</script>'
  })

  it('removes the server-injected blocks and leaves any others', () => {
    applyPageSeo({ title: 'Next page', description: 'd', path: '/support' })
    expect(document.head.querySelectorAll('script[data-ssr]').length).toBe(0)
    expect(document.head.querySelectorAll('script[type="application/ld+json"]').length).toBe(1)
  })

  it('removes them on a noindex page too', () => {
    applyPageSeo({ title: 'Not found', noindex: true })
    expect(document.head.querySelectorAll('script[data-ssr]').length).toBe(0)
  })
})
