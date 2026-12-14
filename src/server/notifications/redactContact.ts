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

// The same things as they appear inside a URL-encoded form body (Twilio's request is one), where
// `+` is `%2B`, `@` is `%40`, and a space is `+` or `%20`.
const ENCODED_EMAIL_RE = /[A-Za-z0-9._%+-]+%40[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
/** An encoded `+`, bracket, space, hyphen or dot between digits. */
const ENCODED_SEPARATOR = '%2B|%28|%29|%20|%2D|%2E'
const ENCODED_PHONE_CANDIDATE_RE = new RegExp(
  `(?<![\\w+%])(?:${ENCODED_SEPARATOR}|[+(])*\\d(?:${ENCODED_SEPARATOR}|[\\d\\s().+-])*\\d(?![\\w])`,
  'gi',
)
const ENCODED_SEPARATOR_RE = new RegExp(ENCODED_SEPARATOR, 'gi')
// A number glued to whatever is before it ("To15551112222"), which the plain rule skips. Only a
// run that ends the token, so the digits inside an account id or a hash stay.
const GLUED_PHONE_RE = /\d{10,15}(?![\w])/g

const digitCount = (text: string): number => text.replace(/\D/g, '').length

/**
 * The most text that is redacted. The patterns take time that grows with the square of the
 * length on some inputs (measured: 11 s for 160 KB of `%28555%29+`), and this runs on the
 * server's one thread. An error message is never usefully this long, so the rest is cut.
 */
export const MAX_REDACTED_CHARS = 4000
export const REDACTION_CUT_MARK = ' …[cut]'

export function redactContactInfo(text: string): string {
  // Cut BEFORE redacting, and never return any of the uncut tail.
  // A number that the cut lands inside would be left too short to match, so the run of number
  // characters at the cut is dropped with the tail.
  const head =
    text.length > MAX_REDACTED_CHARS ? text.slice(0, MAX_REDACTED_CHARS).replace(/[\dA-Fa-f%+().\s-]{1,40}$/, '') : text
  const mark = text.length > MAX_REDACTED_CHARS ? REDACTION_CUT_MARK : ''
  return (
    head
      .replace(ENCODED_EMAIL_RE, '[email]')
      // Only a candidate that really has an encoded character; the rest is the plain rule's job.
      // The two hex digits of each `%XX` are not part of the number, so they are not counted.
      .replace(ENCODED_PHONE_CANDIDATE_RE, (m) =>
        /%/.test(m) && digitCount(m.replace(ENCODED_SEPARATOR_RE, '')) >= MIN_PHONE_DIGITS ? '[phone]' : m,
      )
      .replace(EMAIL_RE, '[email]')
      .replace(PHONE_CANDIDATE_RE, (m) => (digitCount(m) >= MIN_PHONE_DIGITS ? '[phone]' : m))
      .replace(GLUED_PHONE_RE, '[phone]') + mark
  )
}
