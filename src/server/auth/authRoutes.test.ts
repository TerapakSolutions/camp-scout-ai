/** @jest-environment node */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { getDb, __resetDbForTests } from '../db/index.js'
import { users } from '../db/schema.js'
import { handleAuthRoutes } from './authRoutes.js'
import { OAUTH_STATE_COOKIE, SESSION_COOKIE } from './cookies.js'
import { MAINTAINER_EMAILS_ENV } from './maintainers.js'

// Claim names follow Google's documented ID token payload. Values are examples, NOT captured from a
// real sign-in; Google's example shows email_verified as the string "true", so both forms are tested.
const GOOGLE_CLAIMS = {
  iss: 'https://accounts.google.com',
  aud: 'test-client-id',
  sub: '10769150350006150715113082367',
  email: 'owner@example.com',
  email_verified: true,
  name: 'Example Owner',
  picture: 'https://lh3.googleusercontent.com/a/example',
  iat: 1353601026,
  exp: 1353604926,
}

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`
}

interface ResState {
  status: number
  body: string
  headers: Record<string, string | string[]>
}

function mockRes(): { res: ServerResponse; state: ResState } {
  const state: ResState = { status: 0, body: '', headers: {} }
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      if (headers) Object.assign(state.headers, headers)
      return res
    },
    setHeader(name: string, value: string | string[]) {
      state.headers[name] = value
    },
    end(body?: string) {
      state.body = body ?? ''
    },
  }
  return { res: res as unknown as ServerResponse, state }
}

async function callback(claims: Record<string, unknown>): Promise<ResState> {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id_token: idToken(claims) }),
  })) as unknown as typeof fetch

  const req = {
    method: 'GET',
    url: '/auth/google/callback?code=test-code&state=test-state',
    headers: { cookie: `${OAUTH_STATE_COOKIE}=test-state` },
  } as unknown as IncomingMessage
  const { res, state } = mockRes()
  expect(await handleAuthRoutes(req, res)).toBe(true)
  return state
}

const sessionCookies = (state: ResState): string[] =>
  ([] as string[]).concat(state.headers['Set-Cookie'] ?? []).filter((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.startsWith(`${SESSION_COOKIE}=;`))

describe('Google sign-in callback', () => {
  const ENV_NAMES = [
    'DATABASE_PATH',
    'SESSION_SECRET',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'OAUTH_REDIRECT_URL',
    'ALLOWED_EMAILS',
    MAINTAINER_EMAILS_ENV,
  ]
  const prevEnv: Record<string, string | undefined> = {}
  const prevFetch = globalThis.fetch
  let dir: string

  beforeEach(() => {
    for (const name of ENV_NAMES) prevEnv[name] = process.env[name]
    dir = mkdtempSync(join(tmpdir(), 'campscout-auth-'))
    process.env.DATABASE_PATH = join(dir, 'auth.sqlite')
    process.env.SESSION_SECRET = 'test-secret-at-least-16-chars-long'
    process.env.GOOGLE_CLIENT_ID = 'test-client-id'
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret'
    process.env.OAUTH_REDIRECT_URL = 'http://localhost:8080/auth/google/callback'
    // Production shape: open sign-in, and this address is a maintainer.
    delete process.env.ALLOWED_EMAILS
    process.env[MAINTAINER_EMAILS_ENV] = 'owner@example.com'
    __resetDbForTests(null)
  })

  afterEach(() => {
    globalThis.fetch = prevFetch
    __resetDbForTests(null)
    rmSync(dir, { recursive: true, force: true })
    for (const name of ENV_NAMES) {
      if (prevEnv[name] === undefined) delete process.env[name]
      else process.env[name] = prevEnv[name]
    }
  })

  it('signs in a Google account whose email is verified', async () => {
    const state = await callback(GOOGLE_CLAIMS)

    expect(state.status).toBe(302)
    expect(sessionCookies(state)).toHaveLength(1)
    expect(getDb().select().from(users).all().map((u) => u.email)).toEqual(['owner@example.com'])
  })

  it('signs in when email_verified arrives as the string "true"', async () => {
    const state = await callback({ ...GOOGLE_CLAIMS, email_verified: 'true' })

    expect(state.status).toBe(302)
    expect(sessionCookies(state)).toHaveLength(1)
  })

  it('refuses an unverified email: no session, no user row', async () => {
    const state = await callback({ ...GOOGLE_CLAIMS, email_verified: false })

    expect(state.status).toBe(403)
    expect(state.body).toContain('verified')
    expect(sessionCookies(state)).toHaveLength(0)
    expect(getDb().select().from(users).all()).toEqual([])
  })

  it('logs a refusal with the claim type only, never the email', async () => {
    const written: string[] = []
    const spy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    try {
      await callback({ ...GOOGLE_CLAIMS, email_verified: 'false' })
    } finally {
      spy.mockRestore()
    }

    const line = written.find((w) => w.includes('[auth] sign-in refused'))
    expect(line).toContain('(type: string)')
    expect(line).not.toContain('owner@example.com')
    expect(line).not.toContain(GOOGLE_CLAIMS.sub)
  })

  it('refuses a token with no email_verified claim', async () => {
    const { email_verified: _omitted, ...claims } = GOOGLE_CLAIMS

    const state = await callback(claims)

    expect(state.status).toBe(403)
    expect(sessionCookies(state)).toHaveLength(0)
    expect(getDb().select().from(users).all()).toEqual([])
  })
})
