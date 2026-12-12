/** @jest-environment node */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

// The production image copies only some folders of src for the server (see the Dockerfile).
// The server runs from source, so an import of a file outside them passes every local check and
// then stops the server at start. A type-only import is safe: it is removed before the code runs.
describe('what the server imports at run time', () => {
  const root = resolve(__dirname, '..', '..')
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
  /** Folders of src the runtime image has, read from the Dockerfile itself. */
  const shipped = [...dockerfile.matchAll(/^COPY --from=build \/app\/(src\/[\w/-]+) /gm)].map((m) => m[1])

  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return sourceFiles(path)
      return /\.(ts|js|mjs)$/.test(name) && !/\.test\.[jt]sx?$/.test(name) ? [path] : []
    })

  /** Relative imports that exist at run time: every `from '…'` whose statement is not type-only. */
  const runtimeImports = (text: string): string[] =>
    [...text.matchAll(/^(import|export)\b([^'"]*?)\bfrom\s+['"](\.[^'"]+)['"]/gm)]
      .filter((m) => !/^\s+type\b/.test(m[2]))
      .map((m) => m[3])

  it('reads the shipped folders from the Dockerfile', () => {
    expect(shipped).toContain('src/server')
    expect(shipped.length).toBeGreaterThan(1)
  })

  it('tells a type-only import from one that runs', () => {
    const text = [
      "import type { A } from '../../shared/a.js'",
      "export type { B } from '../../shared/b.js'",
      "import {\n  type C,\n  d,\n} from '../../shared/c.js'",
      "import { e } from './e.js'",
    ].join('\n')
    expect(runtimeImports(text)).toEqual(['../../shared/c.js', './e.js'])
  })

  /** The source file an import names, or null if it is not a file in this repo. */
  const resolveImport = (from: string, spec: string): string | null => {
    const base = resolve(dirname(from), spec)
    const stem = base.replace(/\.(js|mjs)$/, '')
    for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.mjs`, join(base, 'index.ts')]) {
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // try the next spelling
      }
    }
    return null
  }

  it('stays inside the folders the image ships, following every file the server loads', () => {
    const outside: string[] = []
    const seen = new Set<string>()
    const queue = sourceFiles(join(root, 'src', 'server'))
    while (queue.length > 0) {
      const file = queue.pop() as string
      if (seen.has(file)) continue
      seen.add(file)
      for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
        const target = resolveImport(file, spec)
        if (!target) continue
        const path = relative(root, target).split(sep).join('/')
        if (!path.startsWith('src/')) continue // server/ and package files are copied whole
        if (shipped.some((s) => path.startsWith(`${s}/`))) queue.push(target)
        else outside.push(`${relative(root, file)} -> ${path}`)
      }
    }
    expect(seen.size).toBeGreaterThan(50)
    expect(outside).toEqual([])
  })
})
