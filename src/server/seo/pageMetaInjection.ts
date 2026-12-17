/**
 * Puts each page's own title, description, canonical, JSON-LD, H1 and intro into the RAW HTML
 * (Epic TB.2, 2026-12-17). Same pattern as seoplatform.ai (trend-dashboard-ui #505).
 *
 * Measured live 12-17: every CampScout page reached a crawler as the same 557-byte shell titled
 * "Camp Scout AI". `applyPageSeo` sets the real values in a useEffect, which no link-preview scraper
 * and no first crawl pass runs.
 *
 * 🔴 THE COPY IS NOT TYPED HERE. It comes from `dist/page-meta.json`, which the build writes from
 * `src/utils/pageMeta.js`, the same functions the pages call.
 *
 * Injecting into #root is safe: `src/Index.jsx` mounts with `createRoot`, which replaces whatever is
 * inside #root. There is no hydration to mismatch.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const MANIFEST_FILE = 'page-meta.json'

export interface PageMetaEntry {
  title: string
  description: string
  canonical?: string
  h1: string
  intro: string
  jsonLd: unknown[]
}

export interface PageManifest {
  version: number
  pages: Record<string, PageMetaEntry>
}

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** The build manifest, or null when absent, unreadable or of an unknown version. */
export function loadPageManifest(distDir: string): PageManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(distDir, MANIFEST_FILE), 'utf8'))
    return parsed && parsed.version === 1 && parsed.pages && typeof parsed.pages === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** `/campgrounds/a/?x=1` → `/campgrounds/a`; the root stays `/`. */
export function normalizePathname(rawUrl: string): string {
  const path = (rawUrl || '/').split('?')[0].split('#')[0] || '/'
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path
}

function jsonLdScripts(blocks: unknown[]): string {
  // `<` is escaped so content can never close the script tag early.
  return blocks
    // ⚠️ Not removed on client navigation, deliberately: every page calls applyPageSeo on MOUNT, so a
    // cleanup there also strips them on the first load, from the rendered DOM Google indexes
    // (src/utils/seo.test.js). After an in-app navigation the loaded page's block stays; crawlers
    // load each URL directly and never see that.
    .map((b) => `  <script type="application/ld+json">${JSON.stringify(b).replace(/</g, '\\u003c')}</script>\n`)
    .join('')
}

/**
 * The shell with this page's head tags and content. A path with no manifest entry (an unknown
 * campground, an app route) gets the shell unchanged; the client then sets noindex as before.
 */
export function injectPageMeta(html: string, rawUrl: string, manifest: PageManifest | null): string {
  if (typeof html !== 'string' || !manifest) return html
  const page = manifest.pages[normalizePathname(rawUrl)]
  if (!page || !page.title) return html

  let out = html.replace(/<title>[^<]*<\/title>/i, () => `<title>${escapeHtml(page.title)}</title>`)
  out = out.replace(
    /<meta name="description" content="[^"]*" \/>/i,
    () => `<meta name="description" content="${escapeHtml(page.description)}" />`,
  )
  const head =
    (page.canonical ? `  <link rel="canonical" href="${escapeHtml(page.canonical)}" />\n` : '') +
    jsonLdScripts(page.jsonLd || [])
  out = out.replace(/<\/head>/i, () => `${head}</head>`)
  const fragment = `<main><h1>${escapeHtml(page.h1)}</h1>${page.intro ? `<p>${escapeHtml(page.intro)}</p>` : ''}</main>`
  return out.replace('<div id="root"></div>', () => `<div id="root">${fragment}</div>`)
}

/**
 * Epic TB.2b (Steve, 2026-12-17): `/` 301s to /campgrounds, with its query. Until now `/` was the
 * sitemap's top URL but served an empty shell that JavaScript redirected; a crawler got "index this"
 * and "go elsewhere" for the same URL. Returns the Location, or null when the request is not for `/`.
 */
export function rootRedirectLocation(method: string | undefined, rawUrl: string | undefined): string | null {
  if (method !== 'GET' && method !== 'HEAD') return null
  const url = rawUrl || '/'
  const queryStart = url.indexOf('?')
  const pathname = queryStart === -1 ? url : url.slice(0, queryStart)
  if (pathname !== '/') return null
  return `/campgrounds${queryStart === -1 ? '' : url.slice(queryStart)}`
}

/** Bounded so a later real home page at `/` can reach returning visitors (Tier 2 on #138). */
export const ROOT_REDIRECT_CACHE_CONTROL = 'public, max-age=3600'

interface RedirectResponse {
  statusCode: number
  setHeader(name: string, value: string): unknown
  end(): unknown
}

/** Answers `/` with the 301 and returns true; returns false for every other request. */
export function sendRootRedirect(req: { method?: string; url?: string }, res: RedirectResponse): boolean {
  const location = rootRedirectLocation(req.method, req.url)
  if (!location) return false
  res.statusCode = 301
  res.setHeader('Location', location)
  res.setHeader('Cache-Control', ROOT_REDIRECT_CACHE_CONTROL)
  res.end()
  return true
}
