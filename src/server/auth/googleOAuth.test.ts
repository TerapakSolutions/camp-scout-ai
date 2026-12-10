/** @jest-environment node */
import { decodeIdToken, exchangeCodeForUser, UnverifiedEmailError } from './googleOAuth.js'

// Claim names follow Google's documented ID token payload
// (https://developers.google.com/identity/openid-connect/openid-connect#an-id-tokens-payload).
// Values are examples, NOT captured from a real sign-in. That page shows email_verified as the
// string "true"; real tokens are expected to carry a boolean. Replace with a captured shape
// after the first real sign-in.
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

  it('accepts email_verified as the string "true", the form Google\'s own example payload shows', () => {
    const token = idToken({ ...GOOGLE_CLAIMS, email_verified: 'true' })
    expect(decodeIdToken(token).email).toBe('camper@example.com')
  })

  it.each([
    ['false', 'string'],
    ['TRUE', 'string'],
    [' true', 'string'],
    [1, 'number'],
    [null, 'null'],
    [false, 'boolean'],
    [{}, 'object'],
  ])('refuses email_verified = %p and reports only its type', (value, claimType) => {
    const token = idToken({ ...GOOGLE_CLAIMS, email_verified: value })
    let thrown: unknown
    try {
      decodeIdToken(token)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(UnverifiedEmailError)
    expect((thrown as UnverifiedEmailError).claimType).toBe(claimType)
  })

  it('reports a missing claim as type "undefined"', () => {
    const { email_verified: _omitted, ...claims } = GOOGLE_CLAIMS
    try {
      decodeIdToken(idToken(claims))
      throw new Error('expected a refusal')
    } catch (error) {
      expect((error as UnverifiedEmailError).claimType).toBe('undefined')
    }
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
