/** @jest-environment node */
import { decodeIdToken, exchangeCodeForUser, UnverifiedEmailError } from './googleOAuth.js'

// Claim names and types follow Google's documented ID token payload
// (https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload).
// Values are examples.
const GOOGLE_CLAIMS = {
  iss: 'https://accounts.google.com',
  azp: '1234987819200.apps.googleusercontent.com',
  aud: '1234987819200.apps.googleusercontent.com',
  sub: '10769150350006150715113082367',
  email: 'camper@example.com',
  email_verified: true,
  at_hash: 'HK6E_P6Dh8Y93mRNtsDB1Q',
  name: 'Example Camper',
  picture: 'https://lh3.googleusercontent.com/a/example',
  given_name: 'Example',
  family_name: 'Camper',
  iat: 1353601026,
  exp: 1353604926,
}

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`
}

describe('decodeIdToken', () => {
  it('returns the user for a verified email', () => {
    expect(decodeIdToken(idToken(GOOGLE_CLAIMS))).toEqual({
      sub: GOOGLE_CLAIMS.sub,
      email: 'camper@example.com',
      name: 'Example Camper',
      picture: GOOGLE_CLAIMS.picture,
    })
  })

  it('refuses an email that Google has not verified', () => {
    const token = idToken({ ...GOOGLE_CLAIMS, email_verified: false })
    expect(() => decodeIdToken(token)).toThrow(UnverifiedEmailError)
  })

  it('refuses a token with no email_verified claim', () => {
    const { email_verified: _omitted, ...claims } = GOOGLE_CLAIMS
    expect(() => decodeIdToken(idToken(claims))).toThrow(UnverifiedEmailError)
  })

  it.each(['true', 'false', 1, null])('refuses email_verified = %p (only boolean true counts)', (value) => {
    const token = idToken({ ...GOOGLE_CLAIMS, email_verified: value })
    expect(() => decodeIdToken(token)).toThrow(UnverifiedEmailError)
  })

  it('still refuses a token with no sub or no email', () => {
    expect(() => decodeIdToken(idToken({ ...GOOGLE_CLAIMS, sub: undefined }))).toThrow('id_token missing sub/email')
    expect(() => decodeIdToken(idToken({ ...GOOGLE_CLAIMS, email: undefined }))).toThrow('id_token missing sub/email')
    expect(() => decodeIdToken('not-a-token')).toThrow('malformed id_token')
  })
})

describe('exchangeCodeForUser', () => {
  const prev = {
    id: process.env.GOOGLE_CLIENT_ID,
    secret: process.env.GOOGLE_CLIENT_SECRET,
    redirect: process.env.OAUTH_REDIRECT_URL,
  }
  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id'
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret'
    process.env.OAUTH_REDIRECT_URL = 'http://localhost:8080/auth/google/callback'
  })
  afterAll(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    restore('GOOGLE_CLIENT_ID', prev.id)
    restore('GOOGLE_CLIENT_SECRET', prev.secret)
    restore('OAUTH_REDIRECT_URL', prev.redirect)
  })

  const tokenResponse = (claims: Record<string, unknown>) =>
    (async () => ({ ok: true, status: 200, json: async () => ({ id_token: idToken(claims) }) })) as unknown as typeof fetch

  it('returns the user when Google reports a verified email', async () => {
    await expect(exchangeCodeForUser('code', tokenResponse(GOOGLE_CLAIMS))).resolves.toEqual(
      expect.objectContaining({ email: 'camper@example.com' }),
    )
  })

  it('rejects when Google reports an unverified email', async () => {
    await expect(
      exchangeCodeForUser('code', tokenResponse({ ...GOOGLE_CLAIMS, email_verified: false })),
    ).rejects.toBeInstanceOf(UnverifiedEmailError)
  })
})
