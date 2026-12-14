/**
 * Provider error text (Twilio, Resend, Pushover) can name the recipient: Twilio 21211 reads
 * "The 'To' number +15551234567 is not a valid phone number.", Resend's testing-mode 403 names
 * the account address. Run any provider error through this before it reaches a log line.
 * Everything else in the message (status, error codes, URLs, timeouts) is kept.
 */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
// A run of digits with phone separators, not glued to a word (so a Twilio SID or a hex id stays).
// It may follow a `+`, which is a space in a form body ("at+555-111-2222"). It may not start
// right after a `%`: those two digits belong to an escape such as `%20`, not to a number.
const PHONE_CANDIDATE_RE = /(?<![\w%])\+?\(?\d[\d\s().+-]*\d(?![\w])/g
/** Fewest digits counted as a phone number (a US number without +1); codes like 21211 are 5. */
const MIN_PHONE_DIGITS = 10

// The same things as they appear inside a URL-encoded form body (Twilio's request is one), where
// `+` is `%2B`, `@` is `%40`, and a space is `+` or `%20`.
// The name before `%40` may hold escapes (`%2B` is the `+` of a tag), but not an encoded space,
// line break, `:`, `=`, `&`, `,`, `<` or another `@`: the words before the address are not part of it.
// It does not start inside an escape, so the `20` of `%20` is not taken as its first characters.
const ENCODED_EMAIL_RE =
  /(?<!%[0-9A-Fa-f]?)(?:[A-Za-z0-9._+-]|%(?!20|0A|0D|3A|3D|26|2C|3C|40)[0-9A-Fa-f]{2})+%40[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gi
/** An encoded `+`, bracket, space, hyphen or dot between digits. */
const ENCODED_SEPARATOR = '%2B|%28|%29|%20|%2D|%2E'
const ENCODED_PHONE_CANDIDATE_RE = new RegExp(
  // It starts right after any whole escape ("at%20555...", "phone%3A555..."), or anywhere that
  // is not inside a word or an escape.
  `(?:(?<=%[0-9A-Fa-f]{2})|(?<![\\w%]))(?:${ENCODED_SEPARATOR}|[+(])*\\d(?:${ENCODED_SEPARATOR}|[\\d\\s().+-])*\\d(?![\\w])`,
  'gi',
)
const ENCODED_SEPARATOR_RE = new RegExp(ENCODED_SEPARATOR, 'gi')
// A number glued to whatever is before it ("To15551112222"), which the plain rule skips. Only a
// run that ends the token, so the digits inside an account id or a hash stay.
// It does not start inside an escape either ("call%2015551112222").
const GLUED_PHONE_RE = /(?<!%[0-9A-Fa-f]?)\d{10,15}(?![\w])/g

const digitCount = (text: string): number => text.replace(/\D/g, '').length

/**
 * The most text that is redacted. The patterns take time that grows with the square of the
 * length on some inputs (measured: 11 s for 160 KB of `%28555%29+`), and this runs on the
 * server's one thread. An error message is never usefully this long, so the rest is cut.
 */
export const MAX_REDACTED_CHARS = 4000
export const REDACTION_CUT_MARK = ' …[cut]'

/** The most that is dropped from the end of one unbroken token. An email address is at most 320. */
const MAX_PARTIAL_TOKEN_CHARS = 320

/**
 * The first `MAX_REDACTED_CHARS` of `text`, without what the cut may have split. A rule matches
 * an address or a number only when it is whole, so a half of one left at the end would be
 * returned as it is.
 *
 * First the unfinished token at the end (an address, an encoded number, any word), unless the cut
 * fell exactly between two tokens. Then the run of number characters before it, for a number
 * written with spaces: "(555) 111-" before "2222".
 */
function cutForRedaction(text: string): string {
  const head = text.slice(0, MAX_REDACTED_CHARS)
  const midToken = /\S/.test(text.charAt(MAX_REDACTED_CHARS))
  const whole = midToken ? head.replace(new RegExp(`\\S{0,${MAX_PARTIAL_TOKEN_CHARS}}$`), '') : head
  return whole.replace(/[\d+().\s-]{1,40}$/, '')
}

export function redactContactInfo(text: string): string {
  // Cut BEFORE redacting, and never return any of the uncut tail.
  const head = text.length > MAX_REDACTED_CHARS ? cutForRedaction(text) : text
  const mark = text.length > MAX_REDACTED_CHARS ? REDACTION_CUT_MARK : ''
  return (
    head
      .replace(ENCODED_EMAIL_RE, '[email]')
      // This rule also takes a number with no `%` in it when the number follows an escape
      // ("call%20555-111-2222"). The plain rule cannot start there: the character before the
      // number is the `0` of `%20`.
      // The two hex digits of each `%XX` are not part of the number, so they are not counted.
      .replace(ENCODED_PHONE_CANDIDATE_RE, (m) =>
        digitCount(m.replace(ENCODED_SEPARATOR_RE, '')) >= MIN_PHONE_DIGITS ? '[phone]' : m,
      )
      .replace(EMAIL_RE, '[email]')
      .replace(PHONE_CANDIDATE_RE, (m) => (digitCount(m) >= MIN_PHONE_DIGITS ? '[phone]' : m))
      .replace(GLUED_PHONE_RE, '[phone]') + mark
  )
}
