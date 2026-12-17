#!/usr/bin/env node
/**
 * Writes dist/page-meta.json: each sitemap URL's title, description, canonical, H1, intro and
 * JSON-LD, from src/utils/pageMeta.js (the functions the pages call). The server puts it into the
 * raw HTML (src/server/seo/pageMetaInjection.ts). Epic TB.2, 2026-12-17.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { campgrounds } from '../src/data/campgrounds.js'
import { buildPageManifest } from '../src/utils/pageMeta.js'

const outDir = process.env.BUILD_OUT_DIR ?? 'docs' // same default as generate-sitemap.mjs; Docker sets dist
const manifest = buildPageManifest(campgrounds)

mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'page-meta.json'), JSON.stringify(manifest), 'utf8')
console.log(`Generated page meta for ${Object.keys(manifest.pages).length} URLs at ${join(outDir, 'page-meta.json')}`)
