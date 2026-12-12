/** @jest-environment node */
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

// An owner alert that is built but never set at startup tells nobody. The start file cannot be
// run in a test (it binds a port), so this reads its code.
describe('server/production.mjs sets up the owner alerts at startup', () => {
  const source = readFileSync(join(__dirname, 'production.mjs'), 'utf8')
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('loads the account alert from the notifications folder', () => {
    expect(code).toMatch(
      /const \{ setProviderAccountAlert \} = require\('\.\.\/src\/server\/notifications\/providerAccountAlert\.ts'\)/,
    )
  })

  it('sends a rejected provider account to the owner by push', () => {
    expect(code).toMatch(/setProviderAccountAlert\(\(message\) => sendPushover\(message, \{ title: '[^']+' \}\)\)/)
  })

  it('still sends a booking-site refusal to the owner by push', () => {
    expect(code).toMatch(/setProviderRefusalAlert\(\(message\) => sendPushover\(message, \{ title: '[^']+' \}\)\)/)
  })

  it('sets both only when push is configured', () => {
    const block = /if \(pushoverConfigured\(\)\) \{([\s\S]*?)\n {2}\}/.exec(code)?.[1] ?? ''
    expect(block).toMatch(/setProviderRefusalAlert\(/)
    expect(block).toMatch(/setProviderAccountAlert\(/)
  })
})
