/**
 * Tell the owner when a provider rejects OUR account, not one camper's message.
 *
 * HTTP 401 or 403 from a text or email provider means the key or the account is not accepted.
 * Every camper's alert then fails, and each is tried only once. The owner is told at most once
 * per channel in a while; every such failure is logged. State is in memory, per process.
 */

/** At most one alert to the owner per channel in this long. */
export const ACCOUNT_ALERT_MIN_INTERVAL_MS = 60 * 60_000

type OwnerAlert = (message: string) => Promise<unknown> | unknown

/** Channels whose provider account the owner can fix, with the words used in the alert. */
const CHANNELS: Record<string, { provider: string; alerts: string }> = {
  sms: { provider: 'Twilio', alerts: 'Text alerts' },
  email: { provider: 'Resend', alerts: 'Email alerts' },
}

const lastAlertAt = new Map<string, number>()
let configuredAlert: OwnerAlert | null = null

export function __resetProviderAccountAlertForTests(): void {
  lastAlertAt.clear()
  configuredAlert = null
}

/** Set once at startup: how the owner is told. Unset, a rejected account is only logged. */
export function setProviderAccountAlert(alert: OwnerAlert | null): void {
  configuredAlert = alert ?? null
}

/** True when the status says the provider does not accept our key or account. */
export function rejectsOurAccount(status: number | undefined): boolean {
  return status === 401 || status === 403
}

/**
 * Note one failed send. Push is left out: the owner's alert is itself a push, so a push that
 * is rejected cannot carry the news.
 *
 * `providerCode` is the provider's own short code or name for the error (Twilio's number,
 * Resend's `name`). It goes in the log only: 403 has more than one cause, and the code says
 * which. The provider's message text is never logged here; it can hold an address.
 */
export function noteSendFailure(
  channel: string,
  status: number | undefined,
  now: number,
  providerCode?: number | string | null,
): void {
  const words = CHANNELS[channel]
  if (!words || !rejectsOurAccount(status)) return
  const code = providerCode == null || providerCode === '' ? undefined : String(providerCode).slice(0, 60)
  console.error(
    JSON.stringify({
      scope: 'notify',
      msg: 'notify_provider_rejected_account',
      channel,
      status,
      ...(code ? { providerCode: code } : {}),
    }),
  )
  const last = lastAlertAt.get(channel)
  if (last !== undefined && now - last < ACCOUNT_ALERT_MIN_INTERVAL_MS) return
  if (!configuredAlert) return
  lastAlertAt.set(channel, now)
  const message = `${words.provider} is rejecting Camp Scout's account (HTTP ${status}). ${words.alerts} to campers are failing until the key or account is fixed.`
  // If the owner was not told, do not keep quiet: the next failure tries again. Only this
  // attempt's own mark is cleared, so a later alert that did go out keeps its quiet period.
  const notTold = (): void => {
    if (lastAlertAt.get(channel) === now) lastAlertAt.delete(channel)
  }
  try {
    void Promise.resolve(configuredAlert(message)).then((sent) => {
      // The push sender answers { ok: false } when the push was not accepted; it does not throw.
      if (sent && typeof sent === 'object' && (sent as { ok?: unknown }).ok === false) notTold()
    }, notTold)
  } catch {
    // An alert that cannot be sent must never break a camper's send.
    notTold()
  }
}
