/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// `npm start` must launch the server the way the Docker image and the CI e2e job do. The server
// entry requires .ts files, which plain `node` cannot resolve ('./x.js' imports that exist only as
// x.ts), so `node server/production.mjs` dies at startup with ERR_MODULE_NOT_FOUND.
const root = join(__dirname, '../..')
const read = (file) => readFileSync(join(root, file), 'utf8')

function dockerCommand() {
  const line = read('Dockerfile')
    .split('\n')
    .filter((l) => l.startsWith('CMD '))
    .pop()
  return JSON.parse(line.slice('CMD '.length))
}

describe('npm start', () => {
  const start = JSON.parse(read('package.json')).scripts.start

  it('runs the same command as the Docker image, minus npx', () => {
    const [npx, ...command] = dockerCommand()
    expect(npx).toBe('npx')
    expect(start).toBe(command.join(' '))
  })

  it('runs the same command as the CI e2e job', () => {
    expect(read('.github/workflows/ci.yml')).toContain(`npx ${start} `)
  })

  it('goes through tsx, not plain node', () => {
    expect(start.split(' ')[0]).toBe('tsx')
  })
})
