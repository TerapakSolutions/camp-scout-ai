/** @jest-environment node */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

// The production image copies only some folders of the repo for the server (see the Dockerfile).
// The server runs from source, so an import of a file outside them passes every local check and
// then stops the server at start. A type-only import is safe: it is removed before the code runs.
describe('what the server loads at run time', () => {
  const root = resolve(__dirname, '..', '..')
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
  /** Folders the runtime image has, read from the Dockerfile itself. */
  const shipped = [...dockerfile.matchAll(/^COPY --from=build \/app\/([\w/.-]+) /gm)].map((m) => m[1])
  /** The file the image starts, read from the Dockerfile's CMD. */
  const entry = /^CMD \[.*"([\w/.-]+\.m?js)"\]/m.exec(dockerfile)?.[1] ?? ''

  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return sourceFiles(path)
      return /\.(ts|js|mjs)$/.test(name) && !/\.test\.[jt]sx?$/.test(name) ? [path] : []
    })

  /**
   * `text` with its comments blanked out. It reads one character at a time and knows strings, so
   * comment marks inside a string (a web address such as 'https://*.example.com') stay as text.
   * It does not parse regular expressions. One that ends in an escaped slash, such as
   * /https?:\/\//, is handled: `//` straight after a backslash is not a comment. One that holds a
   * quote can still confuse it for the rest of that line, and it may then read less or more.
   */
  const withoutComments = (text: string): string => {
    let out = ''
    let quote = ''
    for (let i = 0; i < text.length; i += 1) {
      const two = text.slice(i, i + 2)
      if (quote) {
        if (text[i] === '\\') {
          out += two
          i += 1
          continue
        }
        if (text[i] === quote || (quote !== '`' && text[i] === '\n')) quote = ''
        out += text[i]
      } else if (two === '//' && text[i - 1] !== '\\') {
        while (i < text.length && text[i] !== '\n') i += 1
        out += '\n'
      } else if (two === '/*') {
        const end = text.indexOf('*/', i + 2)
        const stop = end === -1 ? text.length : end + 2
        out += text.slice(i, stop).replace(/[^\n]/g, ' ')
        i = stop - 1
      } else {
        if (text[i] === "'" || text[i] === '"' || text[i] === '`') quote = text[i]
        out += text[i]
      }
    }
    return out
  }

  /**
   * Relative paths a file loads at run time: `import … from`, `export … from` (unless type-only),
   * `import '…'`, and `require('…')` or `import('…')` of a written-out path. `typeof import('…')`
   * is a type and is left out; any other `import('…')` counts, even in a type. That errs strict:
   * the guard may object to a type, but it does not miss a load.
   */
  const runtimeImports = (text: string): string[] => {
    const code = withoutComments(text)
    const from = [...code.matchAll(/^\s*(import|export)\b([^'"]*?)\bfrom\s+['"](\.[^'"]+)['"]/gm)]
      .filter((m) => !/^\s+type\b/.test(m[2]))
      .map((m) => ({ at: m.index, spec: m[3] }))
    const bare = [...code.matchAll(/^\s*import\s+['"](\.[^'"]+)['"]/gm)].map((m) => ({ at: m.index, spec: m[1] }))
    const called = [...code.matchAll(/(typeof\s+)?\b(?:require|import)\(\s*['"](\.[^'"]+)['"]\s*\)/g)]
      .filter((m) => !m[1])
      .map((m) => ({ at: m.index, spec: m[2] }))
    return [...from, ...bare, ...called].sort((a, b) => a.at - b.at).map((m) => m.spec)
  }

  /** The file an import names, or null if no such file is in this repo. */
  const resolveImport = (from: string, spec: string): string | null => {
    const base = resolve(dirname(from), spec)
    const stem = base.replace(/\.(js|mjs)$/, '')
    const endings = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.json']
    const candidates = [base, ...endings.map((e) => stem + e), ...endings.map((e) => join(base, `index${e}`))]
    for (const candidate of candidates) {
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // try the next spelling
      }
    }
    return null
  }

  /** Follow every run-time load from `starts`. Report what is not shipped and what is not found. */
  const walk = (starts: string[]) => {
    const outside: string[] = []
    const unresolved: string[] = []
    const seen = new Set<string>()
    const queue = [...starts]
    const name = (file: string) => relative(root, file).split(sep).join('/')
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file)) continue
      seen.add(file)
      if (!/\.(ts|tsx|js|jsx|mjs)$/.test(file)) continue // data, such as JSON: nothing to follow
      for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
        const target = resolveImport(file, spec)
        if (!target) unresolved.push(`${name(file)} -> ${spec}`)
        else if (shipped.some((s) => name(target) === s || name(target).startsWith(`${s}/`))) queue.push(target)
        else outside.push(`${name(file)} -> ${name(target)}`)
      }
    }
    return { outside, unresolved, seen }
  }

  it('reads the shipped folders and the start file from the Dockerfile', () => {
    expect(shipped).toEqual(expect.arrayContaining(['server', 'src/server']))
    expect(entry).toBe('server/production.mjs')
    expect(statSync(join(root, entry)).isFile()).toBe(true)
  })

  it('tells a type-only import from one that runs, and sees require() and import()', () => {
    const text = [
      "import type { A } from '../../shared/a.js'",
      "export type { B } from '../../shared/b.js'",
      "import {\n  type C,\n  d,\n} from '../../shared/c.js'",
      "import { e } from './e.js'",
      "import './f.js'",
      "const g = require('../g.ts')",
      "const h = await import('./h.js')",
      "// const i = require('./commented.js')",
      "/** @param {import('./jsdoc.js').T} x */",
      "import fs from 'node:fs'",
    ].join('\n')
    expect(runtimeImports(text)).toEqual(['../../shared/c.js', './e.js', './f.js', '../g.ts', './h.js'])
  })

  // A string can hold what looks like the start of a comment: a web address such as
  // 'https://*.example.com' has both. Text after it must still be read.
  it('still sees a load that follows a string holding comment marks', () => {
    const text = [
      "const csp = \"script-src 'self' https://*.example.com\"",
      "const a = await import('./after-string.js')",
      '/** A doc comment that closes the block the string seemed to open. */',
      "const b = require('./after-doc.js')",
      "const c = 'https://example.com'; const d = require('./same-line.js')",
    ].join('\n')
    expect(runtimeImports(text)).toEqual(['./after-string.js', './after-doc.js', './same-line.js'])
  })

  it('still sees a load that follows a regular expression ending in an escaped slash', () => {
    const text = "const web = /^https?:\\/\\//.test(u) ? require('./after-regex.js') : null"
    expect(text).toContain('\\/\\//')
    expect(runtimeImports(text)).toEqual(['./after-regex.js'])
  })

  it('skips a load that is only written in a comment or a type', () => {
    const text = [
      "// const a = require('./line.js')",
      "const x = 1 // was require('./trailing.js')",
      '/*',
      " * const b = require('./block.js')",
      " import c from './block-import.js'",
      ' */',
      "/* inline */ const d = require('./real.js')",
      "type T = typeof import('./type-only.js')",
    ].join('\n')
    expect(runtimeImports(text)).toEqual(['./real.js'])
  })

  it('finds .tsx and .jsx files written without an ending', () => {
    const page = join(root, 'src', 'pages', 'WatchesPageNotChecked.test.jsx')
    expect(resolveImport(page, '../components/WatchCampgroundPicker')).toMatch(/WatchCampgroundPicker\.tsx$/)
    expect(resolveImport(page, '../components/AppShell')).toMatch(/AppShell\.jsx$/)
    expect(resolveImport(page, './no-such-file')).toBeNull()
  })

  it('stays inside what the image ships, from the start file through every file it loads', () => {
    const { outside, unresolved, seen } = walk([join(root, entry), ...sourceFiles(join(root, 'src', 'server'))])
    expect(seen.size).toBeGreaterThan(50)
    expect(seen.has(join(root, 'src', 'server', 'availability', 'scheduler.ts'))).toBe(true)
    expect(unresolved).toEqual([])
    expect(outside).toEqual([])
  })

  it('reaches the watcher from the start file alone', () => {
    const { seen } = walk([join(root, entry)])
    expect(seen.has(join(root, 'src', 'server', 'availability', 'scheduler.ts'))).toBe(true)
    expect(seen.has(join(root, 'src', 'server', 'availability', 'watchStatusText.ts'))).toBe(true)
  })
})
