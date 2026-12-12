/**
 * Watch scheduler. Runs INSIDE the existing always-on server process (the Fly
 * machine is single/always-on because SQLite is single-writer, so an in-process
 * loop is the right fit — no second machine can open the volume). Every tick it:
 *   1. finds active watches due for a poll,
 *   2. fetches each needed (facility, month) ONCE — shared across watches —
 *      through a polite serial loop (spacing + jitter + backoff),
 *   3. diffs fresh vs. the stored snapshot per watch,
 *   4. dispatches alerts, and updates each watch's poll status.
 *
 * `runOneTick` is exported (and pure w.r.t. injected deps) so tests drive it
 * directly with a fake fetch + in-memory DB. Guard with WATCHER_ENABLED in the
 * caller (server/production.mjs).
 */
import { createHash, randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'

import type { Db } from '../db/index.js'
import { availabilitySnapshots, watches, type WatchRow } from '../db/schema.js'
import { fetchMonthAvailability as fetchRecGovMonth } from './recGovAdapter.js'
import { fetchMonthAvailability as fetchRcMonth } from './reserveCaliforniaAdapter.js'
import { fetchMonthAvailability as fetchFlybookMonth } from './flybookAdapter.js'
import { diffAvailability, type WatchMatch } from './diffEngine.js'
import type { FetchAvailabilityResult, NormalizedAvailability, SiteFilters } from './types.js'

/** Availability fetcher per platform (both share the same result shape). */
function fetchMonthFor(
  platform: string,
  facilityId: string,
  monthKey: string,
  fetchImpl?: typeof fetch,
): Promise<FetchAvailabilityResult> {
  const opts = { fetchImpl }
  if (platform === 'reservecalifornia') return fetchRcMonth(facilityId, monthKey, opts)
  if (platform === 'flybook') return fetchFlybookMonth(facilityId, monthKey, opts)
  return fetchRecGovMonth(facilityId, monthKey, opts)
}
import { dispatchMatches, type DispatchDeps } from '../notifications/notifyDispatcher.js'
import { isProviderPaused, noteProviderResult } from './providerRefusal.js'

/** Shown on a watch that was skipped because its booking site refused us. */
export const PAUSED_POLL_STATUS = 'paused: the booking site refused us; retrying soon'

export interface SchedulerOptions {
  tickMs?: number
  defaultPollIntervalSeconds?: number
  fetchSpacingMs?: number
  fetchImpl?: typeof fetch
  now?: () => Date
  dispatchDeps?: DispatchDeps
  /** Backstop: max SMS-sending watches per tick (guards against any fan-out bug). */
  maxSmsPerTick?: number
  /** Budget of booking-site calls for one tick (default MAX_FETCHES_PER_TICK). */
  maxFetchesPerTick?: number
  logger?: (msg: string, extra?: Record<string, unknown>) => void
}

export interface TickSummary {
  watchesPolled: number
  fetches: number
  fetchErrors: number
  alertsSent: number
  /** Due watches left for the next tick because this tick's budget of calls was spent. */
  watchesDeferred: number
}

/**
 * The most calls one tick makes to the booking sites. Limits per account (watchRoute.ts) do not
 * bound the total: enough accounts can ask for more than fits in one poll interval, and then
 * every watch is polled late. At 2.5 s spacing plus jitter, 60 calls take about 3.5 minutes,
 * inside the 5-minute interval. Watches that do not fit wait for the next tick and go first.
 */
export const MAX_FETCHES_PER_TICK = 60

const DEFAULT_TICK_MS = 30_000
const DEFAULT_POLL_INTERVAL_SECONDS = 300
const DEFAULT_FETCH_SPACING_MS = 2_500
const DEFAULT_MAX_SMS_PER_TICK = 10

function hashPayload(payload: string): string {
  return createHash('sha256').update(payload).digest('hex')
}

/**
 * The most months the watcher reads for one watch on one poll. Watch creation limits the range
 * (watchRoute.ts), but a row already saved must not be able to make one tick enormous: ticks run
 * one at a time, so that would starve every other watch.
 */
export const MAX_MONTHS_PER_WATCH = 13

/**
 * The months a watch needs, from this month on, nearest first, at most MAX_MONTHS_PER_WATCH.
 * Months already in the past are never returned, however early the watch starts.
 */
function monthKeysBetween(startDate: string, endDate: string, today: string): string[] {
  const out: string[] = []
  const from = startDate.slice(0, 7) < today.slice(0, 7) ? today : startDate
  let y = Number(from.slice(0, 4))
  let m = Number(from.slice(5, 7))
  const endY = Number(endDate.slice(0, 4))
  const endM = Number(endDate.slice(5, 7))
  while ((y < endY || (y === endY && m <= endM)) && out.length < MAX_MONTHS_PER_WATCH) {
    out.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`)
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out
}

function parseFilters(raw: string | null): SiteFilters | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as SiteFilters
  } catch {
    return null
  }
}

/**
 * How long to wait before reading a campground again after the booking site said it does not
 * exist. Reading it every poll spends the shared call budget and can never find a site. It is
 * still retried, in case the id comes back.
 */
export const NOT_FOUND_RETRY_SECONDS = 6 * 60 * 60
const NOT_FOUND_POLL_STATUS = 'unavailable: campground not found (404)'

function isDue(watch: WatchRow, now: Date, defaultInterval: number): boolean {
  if (watch.status !== 'active') return false
  if (!watch.lastPolledAt) return true
  const ordinary = watch.pollIntervalSeconds ?? defaultInterval
  const interval =
    (watch.lastPollStatus === NOT_FOUND_POLL_STATUS ? Math.max(ordinary, NOT_FOUND_RETRY_SECONDS) : ordinary) * 1000
  return now.getTime() - new Date(watch.lastPolledAt).getTime() >= interval
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const snapshotKey = (platform: string, facilityId: string, monthKey: string) =>
  `${platform}:${facilityId}:${monthKey}`

const SUPPORTED_PLATFORMS = new Set(['recgov', 'reservecalifornia', 'flybook'])

/** Human-readable poll status from the failing HTTP status (0 = network). */
function pollErrorMessage(status: number | undefined, readAnyMonth: boolean): string {
  // "Not found" puts the watch on the slow retry (see isDue). A watch that could read another of
  // its months can still find a site, so it keeps the ordinary interval.
  if (status === 404 && !readAnyMonth) return NOT_FOUND_POLL_STATUS
  if (status === 403) return 'error: blocked by provider (403)'
  if (status && status >= 400) return `error: provider ${status}`
  return 'error: network unreachable'
}

/**
 * Alerts found in a tick that had already sent its cap, held for the next ticks. A read replaces
 * the stored snapshot, so a change is only ever found once: an alert that is not sent or held
 * here is lost. Held in memory, so a restart drops them.
 */
const MAX_PENDING_WATCHES = 1_000
const MAX_PENDING_MATCHES_PER_WATCH = 50
/** A held alert, with how many times sending it has failed on every channel. */
interface HeldAlert {
  match: WatchMatch
  attempts: number
}
const pendingAlerts = new Map<string, HeldAlert[]>()
const slotKey = (match: WatchMatch) => `${match.siteId}|${match.date}`

/**
 * How many times one alert is sent before giving up, when every channel fails. A send that fails
 * is held and tried again on the next tick: the change that earned it is only ever found once.
 * Bounded, so a number that can never be reached is not texted forever. The count belongs to
 * the alert (watch, site, night), not to the watch: one watch can have several alerts fail in a
 * tick, and they must not use up each other's attempts.
 */
export const MAX_ALERT_SEND_ATTEMPTS = 3

export function __resetPendingAlertsForTests(): void {
  pendingAlerts.clear()
}

/** Watches with an alert waiting to be sent. */
export function pendingAlertCount(): number {
  return pendingAlerts.size
}

/** Failed attempts so far for an alert that is being held; 0 if it is not held. */
function heldAttempts(watchId: string, match: WatchMatch): number {
  const key = slotKey(match)
  return pendingAlerts.get(watchId)?.find((h) => slotKey(h.match) === key)?.attempts ?? 0
}

/** Holds what fits. Returns how many alerts could not be held, and so are lost. */
function holdAlert(watchId: string, alerts: HeldAlert[]): number {
  if (alerts.length === 0) return 0
  if (!pendingAlerts.has(watchId) && pendingAlerts.size >= MAX_PENDING_WATCHES) return alerts.length
  const held = pendingAlerts.get(watchId) ?? []
  let dropped = 0
  for (const alert of alerts) {
    const existing = held.find((h) => slotKey(h.match) === slotKey(alert.match))
    if (existing) existing.attempts = Math.max(existing.attempts, alert.attempts)
    else if (held.length >= MAX_PENDING_MATCHES_PER_WATCH) dropped += 1
    else held.push(alert)
  }
  pendingAlerts.set(watchId, held)
  return dropped
}

/** One scheduler pass. Deterministic w.r.t. injected deps for tests. */
export async function runOneTick(
  db: Db,
  options: SchedulerOptions = {},
): Promise<TickSummary> {
  const now = options.now ?? (() => new Date())
  const defaultInterval =
    options.defaultPollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS
  const spacing = options.fetchSpacingMs ?? DEFAULT_FETCH_SPACING_MS
  const maxSmsPerTick =
    options.maxSmsPerTick ??
    (Number(process.env.WATCH_MAX_SMS_PER_TICK) || DEFAULT_MAX_SMS_PER_TICK)
  const log = options.logger ?? (() => {})
  const summary: TickSummary = {
    watchesPolled: 0,
    fetches: 0,
    fetchErrors: 0,
    alertsSent: 0,
    watchesDeferred: 0,
  }

  const nowDate = now()
  const today = nowDate.toISOString().slice(0, 10)

  const allWatches = db.select().from(watches).all()

  // Auto-expire watches whose window has passed.
  for (const w of allWatches) {
    if (w.status === 'active' && w.endDate < today) {
      db.update(watches).set({ status: 'expired' }).where(eq(watches.id, w.id)).run()
    }
  }

  /** The watch as it is NOW, if it should still be alerted. A tick can run for minutes. */
  const stillActive = (watchId: string): WatchRow | null => {
    const current = db.select().from(watches).where(eq(watches.id, watchId)).get()
    return current && current.status === 'active' ? current : null
  }

  /**
   * Send now if this tick has room under its cap; otherwise hold for a later tick. `attemptsSoFar`
   * carries the failed attempts of alerts that were being held (by site and night).
   */
  const sendOrHold = async (
    watchId: string,
    matches: WatchMatch[],
    attemptsSoFar: Map<string, number> = new Map(),
  ): Promise<void> => {
    if (matches.length === 0) return
    const current = stillActive(watchId)
    if (!current) return
    // An alert found again while it is still held keeps the attempts it has already used.
    const withAttempts = (extra: number): HeldAlert[] =>
      matches.map((match) => ({
        match,
        attempts: Math.max(attemptsSoFar.get(slotKey(match)) ?? 0, heldAttempts(watchId, match)) + extra,
      }))
    if (summary.alertsSent >= maxSmsPerTick) {
      const dropped = holdAlert(watchId, withAttempts(0))
      log('watch_sms_cap_reached', { watchId, cap: maxSmsPerTick, held: pendingAlerts.size })
      if (dropped > 0) log('watch_pending_alert_dropped', { watchId, dropped })
      return
    }
    const attempted = withAttempts(1)
    const disp = await dispatchMatches(db, current, matches, options.dispatchDeps)
    summary.alertsSent += disp.sent
    if (disp.sent > 0) log('watch_alerts_sent', { watchId, count: disp.sent })
    if (disp.failed > 0) {
      log('watch_alerts_failed', { watchId, failed: disp.failed, errors: disp.errors })
    }
    if (disp.sent > 0 || disp.failed === 0) return
    /** Stop holding these alerts: an alert can be held and also found again in the same tick. */
    const dropHeld = (alerts: HeldAlert[]): void => {
      const keys = new Set(alerts.map((a) => slotKey(a.match)))
      const left = (pendingAlerts.get(watchId) ?? []).filter((h) => !keys.has(slotKey(h.match)))
      if (left.length > 0) pendingAlerts.set(watchId, left)
      else pendingAlerts.delete(watchId)
    }
    // No send was confirmed. If any channel's send may still have been delivered (a timeout, a
    // dropped connection), sending again could alert the camper twice: it is not retried, and
    // a copy of it that is still held is dropped too.
    if (disp.unconfirmed > 0) {
      log('watch_alert_send_not_retried', { watchId, reason: 'may have been delivered', alerts: matches.length })
      dropHeld(attempted)
      return
    }
    // Every channel refused the request itself (a bad number, a bad key). The same request gets
    // the same answer, so a retry would only spend provider calls.
    if (disp.worthRetrying === 0) {
      log('watch_alert_send_not_retried', { watchId, reason: 'refused for good', alerts: matches.length })
      dropHeld(attempted)
      return
    }
    // Refused, and at least one channel might answer differently next time: hold it and try
    // again on the next tick, a bounded number of times per alert.
    const retry = attempted.filter((a) => a.attempts < MAX_ALERT_SEND_ATTEMPTS)
    const spent = attempted.filter((a) => a.attempts >= MAX_ALERT_SEND_ATTEMPTS)
    if (spent.length > 0) {
      log('watch_alert_send_gave_up', { watchId, attempts: MAX_ALERT_SEND_ATTEMPTS, alerts: spent.length })
      dropHeld(spent)
    }
    const dropped = holdAlert(watchId, retry)
    if (dropped > 0) log('watch_pending_alert_dropped', { watchId, dropped })
  }

  /**
   * Send alerts held from earlier ticks, oldest first, up to the cap. A held alert is judged
   * again against the watch as it is now (dates, minimum nights, filters) and the latest stored
   * read: the run of nights that earned it may be shorter by now, or the watch may ask for more.
   * It is sent with the nights open now, or dropped.
   */
  const sendHeldAlerts = async (): Promise<void> => {
    for (const [watchId, held] of [...pendingAlerts]) {
      if (summary.alertsSent >= maxSmsPerTick) return
      pendingAlerts.delete(watchId)
      const current = stillActive(watchId)
      if (!current) continue
      const constraints = {
        startDate: current.startDate < today ? today : current.startDate,
        endDate: current.endDate,
        minNights: current.minNights,
        filters: parseFilters(current.siteFilters),
      }
      const openNow = new Map<string, WatchMatch[]>()
      const stillOpen: WatchMatch[] = []
      const attemptsSoFar = new Map<string, number>()
      for (const { match, attempts } of held) {
        const monthKey = match.date.slice(0, 7)
        let candidates = openNow.get(monthKey)
        if (!candidates) {
          const row = db
            .select()
            .from(availabilitySnapshots)
            .where(
              eq(
                availabilitySnapshots.snapshotKey,
                snapshotKey(current.platform, current.facilityId, monthKey),
              ),
            )
            .get()
          // With no previous state, every slot that qualifies right now is a candidate.
          candidates = row
            ? diffAvailability(null, JSON.parse(row.payload) as NormalizedAvailability, constraints)
            : []
          openNow.set(monthKey, candidates)
        }
        const openMatch = candidates.find((c) => c.siteId === match.siteId && c.date === match.date)
        if (openMatch) {
          stillOpen.push(openMatch)
          attemptsSoFar.set(slotKey(openMatch), attempts)
        }
      }
      if (stillOpen.length < held.length) {
        log('watch_held_alert_stale', { watchId, held: held.length, stale: held.length - stillOpen.length })
      }
      await sendOrHold(watchId, stillOpen, attemptsSoFar)
    }
  }

  const due = allWatches.filter(
    (w) => w.endDate >= today && isDue(w, nowDate, defaultInterval),
  )
  if (due.length === 0) {
    await sendHeldAlerts()
    return summary
  }

  // Recreation.gov + ReserveCalifornia (per-platform adapters).
  const dueWatchable = due.filter((w) => SUPPORTED_PLATFORMS.has(w.platform))

  // Collect the unique (platform, facility, month) fetches, within this tick's budget of calls.
  // The watch that has waited longest goes first (never polled first of all). A watch is taken
  // whole or left whole: one that does not fit is not polled and not written to, so it is still
  // due and heads the queue on the next tick. The first watch is always taken.
  const maxFetches = options.maxFetchesPerTick ?? MAX_FETCHES_PER_TICK
  // A watch that has never been polled queues by when it was created. Putting it ahead of
  // everyone would let an account that keeps re-creating its watches take every turn.
  const waitingSince = (w: WatchRow): number => Date.parse(w.lastPolledAt ?? w.createdAt) || 0
  const oldestFirst = [...dueWatchable].sort((a, b) => waitingSince(a) - waitingSince(b))
  // Which booking sites are paused is decided ONCE, here, and held for the whole tick. Their
  // watches are planned at no cost, so they must not start calling if the pause ends mid-tick.
  const pausedAtPlan = new Set(
    [...SUPPORTED_PLATFORMS].filter((platform) => isProviderPaused(platform, nowDate.getTime())),
  )
  const needed = new Map<string, { platform: string; facilityId: string; monthKey: string }>()
  const scheduled: WatchRow[] = []
  /** Calls this tick is committed to so far. */
  let planned = 0
  for (const w of oldestFirst) {
    // Skip months already fully in the past.
    const months = monthKeysBetween(w.startDate, w.endDate, today).filter(
      (monthKey) => monthKey >= today.slice(0, 7),
    )
    // A paused booking site gets no call, so its months cost nothing. This matters: its watches
    // are never marked as polled, so they always sort first, and would otherwise use up the
    // budget on every tick while making no call at all.
    const extra = pausedAtPlan.has(w.platform)
      ? 0
      : new Set(
          months
            .map((monthKey) => snapshotKey(w.platform, w.facilityId, monthKey))
            .filter((key) => !needed.has(key)),
        ).size
    if (scheduled.length > 0 && planned + extra > maxFetches) {
      summary.watchesDeferred += 1
      continue
    }
    scheduled.push(w)
    planned += extra
    for (const monthKey of months) {
      needed.set(snapshotKey(w.platform, w.facilityId, monthKey), {
        platform: w.platform,
        facilityId: w.facilityId,
        monthKey,
      })
    }
  }
  if (summary.watchesDeferred > 0) {
    log('watch_tick_budget_reached', { budget: maxFetches, deferred: summary.watchesDeferred })
  }

  // Polite serial fetch. results: key -> { prev, fresh } (fresh null on error).
  const results = new Map<
    string,
    {
      prev: NormalizedAvailability | null
      fresh: NormalizedAvailability | null
      status?: number
      /** Not fetched: the booking site refused us and we are staying away. */
      paused?: boolean
    }
  >()
  let first = true
  for (const { platform, facilityId, monthKey } of needed.values()) {
    // The booking site refused us (this tick, an earlier one, or the campground page): make no
    // call at all. Shared with the availability route, which reads from the same address.
    if (pausedAtPlan.has(platform) || isProviderPaused(platform, now().getTime())) {
      results.set(snapshotKey(platform, facilityId, monthKey), { prev: null, fresh: null, paused: true })
      continue
    }
    if (!first) await sleep(spacing + Math.floor(Math.random() * spacing * 0.4))
    first = false

    const key = snapshotKey(platform, facilityId, monthKey)
    const prevRow = db
      .select()
      .from(availabilitySnapshots)
      .where(eq(availabilitySnapshots.snapshotKey, key))
      .get()
    const prev: NormalizedAvailability | null = prevRow
      ? (JSON.parse(prevRow.payload) as NormalizedAvailability)
      : null

    summary.fetches += 1
    const res = await fetchMonthFor(platform, facilityId, monthKey, options.fetchImpl)
    // Only a call that left this machine says anything about the booking site. An adapter that
    // answered on its own (a bad id, a missing key) must not count toward a pause or an alert.
    if (!res.noCall) {
      noteProviderResult(
        platform,
        { ok: Boolean(res.ok && res.availability), status: res.status },
        'watcher',
        now().getTime(),
      )
    }
    if (!res.ok || !res.availability) {
      summary.fetchErrors += 1
      log('watch_fetch_error', { platform, facilityId, monthKey, status: res.status, error: res.error })
      results.set(key, { prev, fresh: null, status: res.status })
      // Simple backoff: extra pause after an error so we don't hammer.
      await sleep(spacing)
      continue
    }

    const payload = JSON.stringify(res.availability)
    const payloadHash = hashPayload(payload)
    db.insert(availabilitySnapshots)
      .values({ snapshotKey: key, platform, facilityId, monthKey, payload, payloadHash })
      .onConflictDoUpdate({
        target: availabilitySnapshots.snapshotKey,
        set: {
          payload,
          payloadHash,
          fetchedAt: new Date().toISOString().replace('Z', 'Z'),
        },
      })
      .run()
    results.set(key, { prev, fresh: res.availability })
  }

  const diffAndDispatch = async (
    w: WatchRow,
    filters: SiteFilters | null,
    prev: NormalizedAvailability | null,
    fresh: NormalizedAvailability,
  ): Promise<void> => {
    const matches = diffAvailability(prev, fresh, {
      startDate: w.startDate < today ? today : w.startDate,
      endDate: w.endDate,
      minNights: w.minNights,
      filters,
    })
    await sendOrHold(w.id, matches)
  }

  // Held alerts go first: they have waited longest. They are checked against this tick's reads.
  await sendHeldAlerts()

  // Diff + dispatch per watch.
  for (const w of scheduled) {
    summary.watchesPolled += 1
    let hadError = false
    let hadRealError = false
    let fetchedAny = false
    let errorStatus: number | undefined
    const filters = parseFilters(w.siteFilters)

    for (const monthKey of monthKeysBetween(w.startDate, w.endDate, today)) {
      if (monthKey < today.slice(0, 7)) continue
      const r = results.get(snapshotKey(w.platform, w.facilityId, monthKey))
      if (!r || r.fresh === null) {
        hadError = true
        if (!r?.paused) hadRealError = true
        if (r?.status) errorStatus = r.status
        continue
      }
      fetchedAny = true
      await diffAndDispatch(w, filters, r.prev, r.fresh)
    }

    // A watch whose every month was skipped as paused was NOT polled. Leaving lastPolledAt alone
    // keeps it due, so it is polled on the first tick after the pause ends, not a whole poll
    // interval later.
    const polled = fetchedAny || hadRealError || !hadError
    db.update(watches)
      .set({
        ...(polled ? { lastPolledAt: nowDate.toISOString() } : {}),
        lastPollStatus: !hadError
          ? 'ok'
          : hadRealError
            ? pollErrorMessage(errorStatus, fetchedAny)
            : PAUSED_POLL_STATUS,
      })
      .where(eq(watches.id, w.id))
      .run()
  }

  // Every other active watch that covers a month read in this tick is diffed against it too.
  // The read replaced the stored snapshot, so a watch that is polled later (left for the next
  // tick, or simply not due yet) would compare the new state with itself and never see the
  // change. These watches are not polled: nothing is written on them.
  const scheduledIds = new Set(scheduled.map((w) => w.id))
  for (const w of allWatches) {
    if (scheduledIds.has(w.id) || w.status !== 'active' || w.endDate < today) continue
    if (!SUPPORTED_PLATFORMS.has(w.platform)) continue
    const filters = parseFilters(w.siteFilters)
    for (const monthKey of monthKeysBetween(w.startDate, w.endDate, today)) {
      const r = results.get(snapshotKey(w.platform, w.facilityId, monthKey))
      if (r?.fresh) await diffAndDispatch(w, filters, r.prev, r.fresh)
    }
  }

  return summary
}

/**
 * Liveness of the in-process loop, read by `/health/ready` (src/server/health/readiness.ts).
 * Null until startWatchScheduler runs. `lastTickOkAt` moves only when a tick COMPLETES without
 * throwing: per-fetch provider errors are caught inside runOneTick and don't count against it, but
 * a tick that throws (e.g. the DB) does.
 */
export interface WatcherRuntimeStatus {
  startedAt: number
  tickMs: number
  pollIntervalMs: number
  lastTickOkAt: number | null
}

// Held on globalThis, NOT in a module variable: under tsx, server/production.mjs (ESM) and askRoute.ts
// (loaded as CJS — package.json has no "type") each get their OWN instance of this module, so a
// module-level variable set by the scheduler's caller was invisible to /health/ready, which read
// `not_started` while the watcher ran (observed 2026-10-30). Symbol.for is process-wide.
// production.mjs now require()s the server graph, so there is one instance; this stays as a guard.
const STATUS_KEY = Symbol.for('campscout.watcherStatus')
type StatusHolder = { [STATUS_KEY]?: WatcherRuntimeStatus | null }
const holder = globalThis as unknown as StatusHolder

export function getWatcherStatus(): WatcherRuntimeStatus | null {
  const status = holder[STATUS_KEY]
  return status ? { ...status } : null
}

/** Test helper: forget any started scheduler. */
export function __resetWatcherStatusForTests(): void {
  holder[STATUS_KEY] = null
}

/** Start the recurring scheduler. Returns a stop handle. */
export function startWatchScheduler(
  db: Db,
  options: SchedulerOptions = {},
): { stop: () => void } {
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS
  const log = options.logger ?? (() => {})
  let running = false
  const status: WatcherRuntimeStatus = {
    startedAt: Date.now(),
    tickMs,
    pollIntervalMs:
      (options.defaultPollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1000,
    lastTickOkAt: null,
  }
  holder[STATUS_KEY] = status

  const timer = setInterval(() => {
    if (running) return // no overlapping ticks (SQLite single-writer)
    running = true
    void runOneTick(db, options)
      .then((s) => {
        status.lastTickOkAt = Date.now()
        if (s.watchesPolled > 0) log('watch_tick', { ...s })
      })
      .catch((err) => log('watch_tick_error', { error: String(err) }))
      .finally(() => {
        running = false
      })
  }, tickMs)
  if (typeof timer.unref === 'function') timer.unref()

  log('watch_scheduler_started', { tickMs })
  return {
    stop: () => clearInterval(timer),
  }
}
