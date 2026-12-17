/** @jest-environment node */
/**
 * Tier 2 on #138: a 301 with no Cache-Control is cached by browsers indefinitely, so a later real
 * home page at `/` could not reach returning visitors. Bounded to an hour.
 */
import { sendRootRedirect } from './pageMetaInjection'

function fakeRes() {
  const headers = {}
  return {
    headers,
    statusCode: 0,
    ended: false,
    setHeader(name, value) {
      headers[name.toLowerCase()] = value
    },
    end() {
      this.ended = true
    },
  }
}

describe('sendRootRedirect', () => {
  it('answers / with a 301 to /campgrounds that browsers cache for an hour at most', () => {
    const res = fakeRes()
    expect(sendRootRedirect({ method: 'GET', url: '/?region=coast' }, res)).toBe(true)
    expect(res.statusCode).toBe(301)
    expect(res.headers.location).toBe('/campgrounds?region=coast')
    expect(res.headers['cache-control']).toBe('public, max-age=3600')
    expect(res.ended).toBe(true)
  })

  it('leaves every other request alone', () => {
    const res = fakeRes()
    expect(sendRootRedirect({ method: 'GET', url: '/campgrounds' }, res)).toBe(false)
    expect(res.statusCode).toBe(0)
    expect(res.ended).toBe(false)
  })
})
