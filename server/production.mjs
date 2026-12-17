/**
 * Production HTTP server for Camp Scout AI.
 * Serves the built SPA, API routes, and a health check for load balancers.
 */

import { createServer } from 'node:http'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createRequire } from 'node:module'

// Load the server modules with require(), NOT import. package.json has no "type", so tsx compiles
// src/server/**/*.ts as CommonJS. On Node 20 (the Docker runtime), an ESM `import` of those files
// and their own require() of each other gave TWO instances of shared modules (db/index.ts,
// scheduler.ts all loaded twice: two DB handles, two module states). Requiring them keeps the whole
// server graph in one CJS module cache. Adding "type": "module" instead would turn every
// module.exports config (babel, jest, eslint, postcss, tailwind, cypress) and the .test.js files
// into ESM. The paths name the .ts files on purpose: in the runtime image, require('...js') from
// this .mjs file failed with MODULE_NOT_FOUND (tsx did not map it to .ts there; local docker run).
const require = createRequire(import.meta.url)
const { createAskRouteMiddleware } = require('../src/server/api/askRoute.ts')
const { handleAuthRoutes } = require('../src/server/auth/authRoutes.ts')
const { handleCampgroundMediaRoutes } = require('../src/server/campgrounds/campgroundMediaRoute.ts')
const { handleSmsStatusRoute } = require('../src/server/notifications/smsStatusRoute.ts')
const { handleWatchRoutes } = require('../src/server/api/watchRoute.ts')
const { handleAvailabilityRoute } = require('../src/server/api/availabilityRoute.ts')
const { startWatchScheduler } = require('../src/server/availability/scheduler.ts')
const { setProviderRefusalAlert } = require('../src/server/availability/providerRefusal.ts')
const { pushoverConfigured, sendPushover } = require('../src/server/notifications/pushoverSender.ts')
const { setProviderAccountAlert } = require('../src/server/notifications/providerAccountAlert.ts')
const { getDb } = require('../src/server/db/index.ts')
const { setSecurityHeaders } = require('../src/server/securityHeaders.ts')
const { checkLimitSettingsAtStartup } = require('../src/server/api/requestGuardrails.ts')
const { checkAiLimitSettingsAtStartup } = require('../src/server/ai/aiLimitSettingsAtStartup.ts')
const { runStartupStep } = require('../src/server/startupStep.ts')
const { injectPageMeta, loadPageManifest, rootRedirectLocation } = require('../src/server/seo/pageMetaInjection.ts')

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const STATIC_ROOT = join(__dirname, '../dist')
const PORT = Number(process.env.PORT) || 8080

/** @type {Record<string, string>} */
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.xml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const apiMiddleware = createAskRouteMiddleware()

/**
 * Resolves a request path to a file under STATIC_ROOT, blocking traversal.
 * @param {string} requestPath
 * @returns {string | null}
 */
function resolveStaticPath(requestPath) {
  const pathname = decodeURIComponent(requestPath.split('?')[0] || '/')
  const relativePath = pathname === '/' ? '/index.html' : pathname
  const resolvedPath = join(STATIC_ROOT, relativePath)
  const normalizedRoot = join(STATIC_ROOT, '/')

  if (!resolvedPath.startsWith(normalizedRoot)) {
    return null
  }

  return resolvedPath
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} filePath
 */
function sendStaticFile(res, filePath) {
  const extension = extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[extension] ?? 'application/octet-stream'

  res.statusCode = 200
  res.setHeader('Content-Type', contentType)
  createReadStream(filePath).pipe(res)
}

/**
 * Epic TB.2 (2026-12-17): the SPA shell, with this page's own title, description, canonical,
 * JSON-LD, H1 and intro in the raw HTML (`src/server/seo/pageMetaInjection.ts`). The shell and
 * the manifest are read once; a missing manifest (dev, partial build) serves the plain shell.
 * @type {{ html: string, manifest: unknown } | null}
 */
let spaIndex = null

/** Read once. Called at startup too, so a missing manifest shows in the deploy logs. @param {string} indexPath */
function loadSpaIndex(indexPath) {
  if (!spaIndex) {
    const manifest = loadPageManifest(STATIC_ROOT)
    if (!manifest) console.warn('[seo] dist/page-meta.json missing or unreadable; serving the plain SPA shell')
    spaIndex = { html: readFileSync(indexPath, 'utf8'), manifest }
  }
  return spaIndex
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} indexPath
 */
function sendSpaIndex(req, res, indexPath) {
  loadSpaIndex(indexPath)
  res.statusCode = 200
  res.setHeader('Content-Type', MIME_TYPES['.html'])
  res.end(injectPageMeta(spaIndex.html, req.url ?? '/', spaIndex.manifest))
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function serveStaticOrSpa(req, res) {
  let filePath
  try {
    filePath = resolveStaticPath(req.url ?? '/')
  } catch {
    // Malformed percent-encoding in the URL (e.g. "/foo%") throws URIError —
    // respond 400 instead of crashing the request handler.
    res.statusCode = 400
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ error: 'Malformed request URL.' }))
    return
  }

  const indexPath = join(STATIC_ROOT, 'index.html')

  // `/` resolves to index.html as a file; it still needs this page's head tags (below).
  if (filePath && filePath !== indexPath && existsSync(filePath) && statSync(filePath).isFile()) {
    sendStaticFile(res, filePath)
    return
  }

  if (existsSync(indexPath)) {
    sendSpaIndex(req, res, indexPath)
    return
  }

  res.statusCode = 503
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: 'Application is not built yet.' }))
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<void>}
 */
function runApiMiddleware(req, res) {
  return new Promise((resolve) => {
    apiMiddleware(req, res, resolve)
  })
}

const server = createServer(async (req, res) => {
  setSecurityHeaders(res)

  // `/` → /campgrounds, 301 (Epic TB.2b). Before any route, so a crawler never gets the shell for `/`.
  const rootRedirect = rootRedirectLocation(req.method, req.url)
  if (rootRedirect) {
    res.statusCode = 301
    res.setHeader('Location', rootRedirect)
    res.end()
    return
  }

  // Auth routes: /auth/google, /auth/google/callback, /auth/logout, /auth/me.
  if (await handleAuthRoutes(req, res)) {
    return
  }

  // Official campground photos (RIDB), session-gated, no DB.
  if (await handleCampgroundMediaRoutes(req, res)) {
    return
  }

  // SMS delivery-status diagnostic.
  if (await handleSmsStatusRoute(req, res)) {
    return
  }

  // Availability-watch API (per-user session auth + lazy DB inside).
  if (await handleWatchRoutes(req, res)) {
    return
  }

  // Live availability for a campground page (signed-in users; cached per campground-month).
  if (await handleAvailabilityRoute(req, res)) {
    return
  }

  await runApiMiddleware(req, res)

  if (res.writableEnded) {
    return
  }

  serveStaticOrSpa(req, res)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Camp Scout AI listening on http://0.0.0.0:${PORT}`)

  // A request limit setting that is ignored or capped shows in the startup logs, not on the first
  // request that reads it. The same for the settings that bound AI spend (budgets, cost cap, token
  // and rate limits). Each check is guarded: if one ever throws, it is logged and the server and
  // watcher still start.
  runStartupStep('request limit settings', () => checkLimitSettingsAtStartup())
  runStartupStep('AI spend limit settings', () => checkAiLimitSettingsAtStartup())
  // The SPA shell and dist/page-meta.json: a missing manifest warns here, in the deploy logs.
  runStartupStep('SPA shell and page meta', () => {
    const indexPath = join(STATIC_ROOT, 'index.html')
    if (existsSync(indexPath)) loadSpaIndex(indexPath)
  })

  // Tell the owner when a booking site refuses us. Unconfigured, a refusal is only logged.
  if (pushoverConfigured()) {
    setProviderRefusalAlert((message) => sendPushover(message, { title: 'Camp Scout: booking site refused us' }))
    // Tell the owner when a text or email provider rejects our key or account.
    setProviderAccountAlert((message) => sendPushover(message, { title: 'Camp Scout: alerts are failing' }))
  }

  // Availability watcher: only in prod (WATCHER_ENABLED), started AFTER the
  // HTTP server binds so the health check is never starved. In-process because
  // SQLite is single-writer / single-machine.
  if (process.env.WATCHER_ENABLED === 'true') {
    try {
      startWatchScheduler(getDb(), {
        defaultPollIntervalSeconds: Number(process.env.WATCH_POLL_INTERVAL_SECONDS) || 300,
        logger: (msg, extra) =>
          console.log(JSON.stringify({ scope: 'watcher', msg, ...(extra ?? {}) })),
      })
    } catch (err) {
      console.error('watch scheduler failed to start:', err)
    }
  }
})
