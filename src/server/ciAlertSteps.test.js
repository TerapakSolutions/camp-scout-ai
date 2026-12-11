/** @jest-environment node */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Found 2026-12-10: main's gate failed, and the "gate FAILED on main" Slack alert exited 127 with
// "scripts/ci/slack-alert.sh: No such file or directory". The `verify` job had no checkout step, so
// the script it calls was not on the runner. A job starts with an empty workspace.
const root = join(__dirname, '../..')
const ALERT_SCRIPT = 'scripts/ci/slack-alert.sh'
const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')

/** Split the workflow into its jobs: { name, body } for each two-space-indented key under `jobs:`. */
function jobs(text) {
  const lines = text.slice(text.indexOf('\njobs:\n')).split('\n')
  const found = []
  for (const line of lines) {
    const start = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (start) found.push({ name: start[1], body: [] })
    else if (found.length > 0) found[found.length - 1].body.push(line)
  }
  return found.map((job) => ({ name: job.name, body: job.body.join('\n') }))
}

const alertingJobs = jobs(workflow).filter((job) => job.body.includes(ALERT_SCRIPT))

describe('CI jobs that send a Slack alert', () => {
  it('finds the alert script and the jobs that call it', () => {
    expect(existsSync(join(root, ALERT_SCRIPT))).toBe(true)
    expect(alertingJobs.map((job) => job.name)).toEqual(
      expect.arrayContaining(['verify', 'deploy-staging', 'deploy']),
    )
  })

  it.each(alertingJobs.map((job) => [job.name, job.body]))(
    '%s checks out the repo before it calls the alert script',
    (_name, body) => {
      const checkout = body.indexOf('uses: actions/checkout@')
      expect(checkout).toBeGreaterThanOrEqual(0)
      expect(checkout).toBeLessThan(body.indexOf(ALERT_SCRIPT))
    },
  )

  it('checks out in the gate job only when the alert will run', () => {
    const verify = alertingJobs.find((job) => job.name === 'verify').body
    const alertIf = /- name: Say so if the gate failed on main\n\s+if: (.+)\n/.exec(verify)[1]
    const checkoutIf = /- name: [^\n]+\n\s+if: (.+)\n\s+uses: actions\/checkout@/.exec(verify)
    expect(checkoutIf).not.toBeNull()
    expect(checkoutIf[1]).toBe(alertIf)
  })
})
