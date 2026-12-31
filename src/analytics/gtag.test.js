/**
 * Runs gtag.js and checks what it hands to Google. Jest can't load import.meta, so the source is run
 * with a Measurement ID in its place, as the Vite build does. The older tests only read the file as text, which
 * is how a page_view without a page_referrer went unnoticed: gtag filled in the raw previous address.
 */
import fs from 'node:fs'
import path from 'node:path'

import * as gaPrivacy from './gaPrivacy'

const HOST = 'https://campscout.terapak.com'

function load(href, referrer) {
  const source = fs
    .readFileSync(path.join(__dirname, 'gtag.js'), 'utf8')
    .replace('import.meta.env.VITE_GA_MEASUREMENT_ID', "'G-TEST'")
    .replace(/^import \{([^}]*)\} from '\.\/gaPrivacy\.js';$/m, 'const {$1} = gaPrivacy;')
    .replace(/^export /gm, '')
  const url = new URL(href)
  const document = { referrer, createElement: () => ({}), head: { appendChild: () => {} } }
  const window = { location: { href, origin: url.origin, hostname: url.hostname }, document }
  const run = new Function('gaPrivacy', 'window', 'document', `${source}\nreturn { initAnalytics, trackPageView };`)
  const ga = run(gaPrivacy, window, document)
  const sent = (kind, name) =>
    (window.dataLayer ?? []).map((args) => Array.from(args)).filter(([k, n]) => k === kind && n === name)
  return { ...ga, sent }
}

describe('what gtag.js sends', () => {
  it('in-app page_view: the referrer never carries the donation session, ZIP, or search text', () => {
    const ga = load(`${HOST}/campgrounds?tag=lake&zip=95709`, `${HOST}/donation-success?session_id=cs_test_abc&q=x`)
    ga.initAnalytics()
    ga.trackPageView('/campgrounds?tag=lake&zip=95709')

    expect(ga.sent('event', 'page_view')).toEqual([
      [
        'event',
        'page_view',
        {
          page_path: '/campgrounds?tag=lake',
          page_location: `${HOST}/campgrounds?tag=lake`,
          page_referrer: `${HOST}/donation-success`,
        },
      ],
    ])
  })

  it('in-app page_view: always sets a referrer, so gtag never falls back to the raw previous address', () => {
    const ga = load(`${HOST}/campgrounds`, '')
    ga.initAnalytics()
    ga.trackPageView('/campgrounds')
    expect(ga.sent('event', 'page_view')[0][2].page_referrer).toBe(`${HOST}/`)
  })

  it('landing page_view: a full page load from our own site is sanitized too', () => {
    const ga = load(`${HOST}/campgrounds`, `${HOST}/donation-success?session_id=cs_test_abc`)
    ga.initAnalytics()
    expect(ga.sent('config', 'G-TEST')[0][2].page_referrer).toBe(`${HOST}/donation-success`)
  })

  it('landing page_view: keeps where the visit came from', () => {
    for (const [referrer, expected] of [
      ['https://www.linkedin.com/', 'https://www.linkedin.com/'],
      ['android-app://com.linkedin.android/', 'android-app://com.linkedin.android/'],
    ]) {
      const ga = load(`${HOST}/campgrounds`, referrer)
      ga.initAnalytics()
      expect(ga.sent('config', 'G-TEST')[0][2].page_referrer).toBe(expected)
    }
  })

  it('landing page_view: a direct visit is not reported as coming from our own site', () => {
    const ga = load(`${HOST}/campgrounds`, '')
    ga.initAnalytics()
    expect(ga.sent('config', 'G-TEST')[0][2]).not.toHaveProperty('page_referrer')
  })
})
