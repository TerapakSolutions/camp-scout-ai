/**
 * One shared record of "the booking site refused us", per platform.
 *
 * The watcher and the campground page read a booking site from the SAME address. If either is
 * refused (403 or 429), both must stop calling for a while, or the one that keeps going can get
 * the address blocked for good. State is in memory, per process: the app runs as one process.
 *
 * A refusal does not always carry a status. A dropped connection, or a challenge page that is
 * not JSON, arrives with none. Several of those in a row are treated as a refusal too.
 */

export const PROVIDER_PAUSE_MS = 10 * 60_000
/** Failures with no HTTP status, in a row, before the platform is paused. */
export const SILENT_FAILURES_BEFORE_PAUSE = 5
/** At most one alert per platform in this long, however many refusals arrive. */
export const ALERT_MIN_INTERVAL_MS = 60 * 60_000

/** What made the call that was refused. Used as is in the log and in the owner's alert. */
export type RefusalSeenBy = 'page' | 'watcher' | 'new-watch check'

export interface ProviderResult {
  ok: boolean
  status?: number | null
}

export interface ProviderRefusalDeps {
  alert?: (message: string) => Promise<unknown> | unknown
}

interface PlatformState {
  pausedUntil: number
  silentFailures: number
  lastAlertAt: number | null
}

const PLATFORM_NAMES: Record<string, string> = {
  recgov: 'Recreation.gov',
  reservecalifornia: 'ReserveCalifornia',
  flybook: 'Flybook',
}

const states = new Map<string, PlatformState>()
let configuredAlert: ProviderRefusalDeps['alert'] | null = null

function stateFor(platform: string): PlatformState {
  let state = states.get(platform)
  if (!state) {
    state = { pausedUntil: 0, silentFailures: 0, lastAlertAt: null }
    states.set(platform, state)
  }
  return state
}

export function __resetProviderRefusalForTests(): void {
  states.clear()
  configuredAlert = null
}

/** Set once at startup: how the owner is told. Unset, a refusal is only logged. */
export function setProviderRefusalAlert(alert: ProviderRefusalDeps['alert'] | null): void {
  configuredAlert = alert ?? null
}

export function isProviderPaused(platform: string, now: number): boolean {
  const state = states.get(platform)
  return Boolean(state && now < state.pausedUntil)
}

function pause(
  platform: string,
  state: PlatformState,
  reason: string,
  status: number | null,
  seenBy: RefusalSeenBy,
  now: number,
  deps: ProviderRefusalDeps,
): void {
  const alreadyPaused = now < state.pausedUntil
  state.pausedUntil = now + PROVIDER_PAUSE_MS
  state.silentFailures = 0
  // Every pause that STARTS is logged, so the watcher never goes quiet without a record.
  if (alreadyPaused) return
  console.error(
    JSON.stringify({
      scope: 'availability',
      msg: 'upstream_refused_pausing',
      platform,
      status,
      seenBy,
      pauseMs: PROVIDER_PAUSE_MS,
    }),
  )
  // Only the push to the owner is held back.
  if (state.lastAlertAt !== null && now - state.lastAlertAt < ALERT_MIN_INTERVAL_MS) return
  state.lastAlertAt = now
  const alert = deps.alert ?? configuredAlert
  if (!alert) return
  const name = PLATFORM_NAMES[platform] ?? platform
  const minutes = Math.round(PROVIDER_PAUSE_MS / 60_000)
  const message = `${name} ${reason}, seen by the ${seenBy}. Camp Scout stopped calling it for ${minutes} minutes. Watches and live availability are paused until then.`
  try {
    void Promise.resolve(alert(message)).catch(() => {})
  } catch {
    // An alert that cannot be sent must never break a read.
  }
}

/** Report the outcome of one call to a booking site. Call it for every call, good or bad. */
export function noteProviderResult(
  platform: string,
  result: ProviderResult,
  seenBy: RefusalSeenBy,
  now: number,
  deps: ProviderRefusalDeps = {},
): void {
  const state = stateFor(platform)
  if (result.ok) {
    state.silentFailures = 0
    return
  }
  const status = result.status || null
  if (status === 403 || status === 429) {
    pause(platform, state, `refused Camp Scout (HTTP ${status})`, status, seenBy, now, deps)
    return
  }
  if (status !== null) {
    // It answered with something ordinary (a 404, a 5xx): we are getting through.
    state.silentFailures = 0
    return
  }
  state.silentFailures += 1
  if (state.silentFailures >= SILENT_FAILURES_BEFORE_PAUSE) {
    pause(platform, state, `gave no answer ${SILENT_FAILURES_BEFORE_PAUSE} times in a row`, null, seenBy, now, deps)
  }
}
