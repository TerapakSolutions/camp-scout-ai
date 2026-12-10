/** @jest-environment node */
import { isMaintainerEmail, MAINTAINER_EMAILS_ENV } from './maintainers.js'

describe('isMaintainerEmail', () => {
  const prev = process.env[MAINTAINER_EMAILS_ENV]
  afterEach(() => {
    if (prev === undefined) delete process.env[MAINTAINER_EMAILS_ENV]
    else process.env[MAINTAINER_EMAILS_ENV] = prev
  })

  it('allows nobody when no list is set', () => {
    delete process.env[MAINTAINER_EMAILS_ENV]
    expect(isMaintainerEmail('anyone@example.com')).toBe(false)
  })

  it('allows nobody when the list is blank', () => {
    process.env[MAINTAINER_EMAILS_ENV] = ' , '
    expect(isMaintainerEmail('anyone@example.com')).toBe(false)
    expect(isMaintainerEmail('')).toBe(false)
  })

  it('permits only listed emails, ignoring case and spaces', () => {
    process.env[MAINTAINER_EMAILS_ENV] = 'owner@example.com, Second@Example.com'
    expect(isMaintainerEmail('owner@example.com')).toBe(true)
    expect(isMaintainerEmail(' OWNER@example.com ')).toBe(true)
    expect(isMaintainerEmail('second@example.com')).toBe(true)
    expect(isMaintainerEmail('stranger@example.com')).toBe(false)
    expect(isMaintainerEmail('')).toBe(false)
    expect(isMaintainerEmail(null)).toBe(false)
    expect(isMaintainerEmail(undefined)).toBe(false)
  })
})
