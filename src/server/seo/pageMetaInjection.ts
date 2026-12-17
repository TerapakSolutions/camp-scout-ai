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
