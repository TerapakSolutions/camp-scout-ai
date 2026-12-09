/** @jest-environment node */
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

// Guard for the tsx double-load: on Node 20 (the Docker runtime) an ESM `import` of the server's
// .ts modules from this .mjs entry, plus their own require() of each other, gave two instances of
// shared modules (db/index.ts, scheduler.ts). The entry must load the server graph via require().
describe('server/production.mjs loads the server graph through one module system', () => {
  const source = readFileSync(join(__dirname, 'production.mjs'), 'utf8')

  it('has no static ESM import of ../src/server modules', () => {
    expect(source).not.toMatch(/^\s*import\s[^;]*from\s+['"]\.\.\/src\/server\//m)
  })

  it('requires the server modules (by .ts path) through createRequire', () => {
    expect(source).toMatch(/createRequire\(import\.meta\.url\)/)
    expect(source).toMatch(/require\('\.\.\/src\/server\/availability\/scheduler\.ts'\)/)
    expect(source).toMatch(/require\('\.\.\/src\/server\/db\/index\.ts'\)/)
  })
})
