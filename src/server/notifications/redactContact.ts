/**
 * Provider error text (Twilio, Resend, Pushover) can name the recipient: Twilio 21211 reads
 * "The 'To' number +15551234567 is not a valid phone number.", Resend's testing-mode 403 names
 * the account address. Run any provider error through this before it reaches a log line.
 * Everything else in the message (status, error codes, URLs, timeouts) is kept.
 */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
// A run of digits with phone separators, not glued to a word (so a Twilio SID or a hex id stays).
const PHONE_CANDIDATE_RE = /(?<![\w+])\+?\(?\d[\d\s().-]*\d(?![\w])/g
/** Fewest digits counted as a phone number (a US number without +1); codes like 21211 are 5. */
const MIN_PHONE_DIGITS = 10

export function redactContactInfo(text: string): string {
  return text
    .replace(EMAIL_RE, '[email]')
    .replace(PHONE_CANDIDATE_RE, (m) => (m.replace(/\D/g, '').length >= MIN_PHONE_DIGITS ? '[phone]' : m))
}
