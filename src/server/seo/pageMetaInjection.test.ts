/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { injectPageMeta, loadPageManifest, rootRedirectLocation } from './pageMetaInjection'

const SHELL = [
  '<!DOCTYPE html><html lang="en"><head>',
  '  <meta name="description" content="Shell description" />',
  '  <title>Camp Scout AI</title>',
  '</head><body>',
  '  <div id="root"></div>',
  '</body></html>',
].join('\n')

const MANIFEST = {
  version: 1,
  pages: {
    '/campgrounds/a': {
      title: 'Camp A & "B", Coast — Camp Scout AI',
      description: 'Camp <A> description',
      canonical: 'https://campscout.terapak.com/campgrounds/a',
      h1: 'Camp A & B',
      intro: 'Near <the> coast.',
      jsonLd: [{ '@context': 'https://schema.org', '@type': 'Campground', name: '</script><b>' }],
    },
  },
}

describe('injectPageMeta', () => {
  const html = injectPageMeta(SHELL, '/campgrounds/a', MANIFEST)

  it('replaces the title and description with the page own, escaped', () => {
    expect(html).toContain('<title>Camp A &amp; &quot;B&quot;, Coast — Camp Scout AI</title>')
    expect(html).toContain('<meta name="description" content="Camp &lt;A&gt; description" />')
    expect(html).not.toContain('Shell description')
  })

  it('adds an absolute canonical and the JSON-LD inside the head, safe from </script>', () => {
    const head = html.slice(0, html.indexOf('</head>'))
    expect(head).toContain('<link rel="canonical" href="https://campscout.terapak.com/campgrounds/a" />')
    expect(head).toContain('<script type="application/ld+json" data-ssr>')
    expect(head).not.toContain('</script><b>')
    expect(head).toContain('\\u003c/script>')
  })

  it('puts the H1 and intro inside #root, escaped (createRoot replaces it on mount)', () => {
    expect(html).toContain('<div id="root"><main><h1>Camp A &amp; B</h1><p>Near &lt;the&gt; coast.</p></main></div>')
  })

  it('matches a trailing slash and ignores the query', () => {
    expect(injectPageMeta(SHELL, '/campgrounds/a/?region=x', MANIFEST)).toContain('<h1>Camp A &amp; B</h1>')
  })

  it.each(['/campgrounds/unknown-id', '/settings', '/index.html'])('leaves %s untouched', (p) => {
    expect(injectPageMeta(SHELL, p, MANIFEST)).toBe(SHELL)
  })

  it('leaves the shell untouched without a manifest', () => {
    expect(injectPageMeta(SHELL, '/campgrounds/a', null)).toBe(SHELL)
  })
})

describe('a page that declares no canonical', () => {
  it('gets its head tags, JSON-LD and H1, but no canonical link', () => {
    const noCanonical = { ...MANIFEST.pages['/campgrounds/a'], canonical: undefined }
    const html = injectPageMeta(SHELL, '/', { version: 1, pages: { '/': noCanonical } })
    expect(html).toContain('<h1>Camp A &amp; B</h1>')
    expect(html).toContain('application/ld+json')
    expect(html).not.toContain('rel="canonical"')
  })
})

describe('loadPageManifest', () => {
  it('returns null when the file is missing, instead of throwing', () => {
    expect(loadPageManifest('/nonexistent-dir-for-test')).toBeNull()
  })
})

/**
 * Tier 1 follow-up on #137: the regexes must match the REAL shell. The tests above use a
 * hand-written SHELL, so a reformatted index.html would silently stop the description swap.
 */
describe('against the real index.html', () => {
  const REAL = readFileSync(join(__dirname, '..', '..', '..', 'index.html'), 'utf8')

  it('replaces both the title and the description, and fills #root', () => {
    const html = injectPageMeta(REAL, '/campgrounds/a', MANIFEST)
    expect(html).toContain('<title>Camp A &amp; &quot;B&quot;, Coast — Camp Scout AI</title>')
    expect(html).toContain('<meta name="description" content="Camp &lt;A&gt; description" />')
    expect(html).not.toContain('browse real Northern California campgrounds from official park sources')
    expect(html).toContain('<div id="root"><main><h1>')
  })
})

/** Tier 1 follow-up on #137: the server's JSON-LD is marked so the client can drop it on navigation. */
describe('server-injected structured data', () => {
  it('is marked data-ssr', () => {
    expect(injectPageMeta(SHELL, '/campgrounds/a', MANIFEST)).toContain('<script type="application/ld+json" data-ssr>')
  })
})

describe('rootRedirectLocation', () => {
  it.each([
    ['/', '/campgrounds'],
    ['/?region=coast', '/campgrounds?region=coast'],
  ])('%s → %s', (url, location) => {
    expect(rootRedirectLocation('GET', url)).toBe(location)
    expect(rootRedirectLocation('HEAD', url)).toBe(location)
  })

  it.each([['GET', '/campgrounds'], ['GET', '/index.html'], ['GET', '/support'], ['POST', '/']])(
    '%s %s is not redirected',
    (method, url) => {
      expect(rootRedirectLocation(method, url)).toBeNull()
    },
  )
})
